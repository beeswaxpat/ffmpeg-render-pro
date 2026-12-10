/**
 * Parallel Renderer - Split renders across N worker threads
 *
 * Splits frame ranges across workers, each encoding independently to a
 * segment MP4 (CPU x264 or parallel GPU when enabled), then stream-copy
 * concats the result into a faststart MP4.
 */
const { Worker } = require('worker_threads');
const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { concatSegments } = require('./concat');
const { getOptimalWorkers, planWorkers, computeTotalFrames } = require('./config');
const { ProgressTracker } = require('./progress');
const { startDashboard } = require('./dashboard-server');
const {
  checkFFmpeg,
  validateResolution,
  detectGPU,
  getCodecArgs,
  isHardwareEncoder,
  GPU_MIN_DIMENSION,
} = require('./gpu-detect');
const { ffprobeBin } = require('./ffmpeg-bin');

const STALE_TEMP_AGE_MS = 24 * 60 * 60 * 1000;

function makeAbortError() {
  const err = new Error('Render aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * Remove leftover `.parallel-temp*` dirs from hard-killed renders (>24h old).
 */
function sweepStaleTempDirs(outputDir) {
  let entries;
  try { entries = fs.readdirSync(outputDir); } catch { return; }
  for (const name of entries) {
    if (!/^\.parallel-temp(-[0-9a-f]+)?$/.test(name)) continue;
    const dir = path.join(outputDir, name);
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
      let newest = fs.statSync(dir).mtimeMs;
      for (const f of fs.readdirSync(dir)) {
        const m = fs.statSync(path.join(dir, f)).mtimeMs;
        if (m > newest) newest = m;
      }
      if (Date.now() - newest > STALE_TEMP_AGE_MS) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    } catch {}
  }
}

/**
 * Best-effort output verification via one container-metadata ffprobe read.
 */
function verifyOutput(outputPath, totalFrames, fps) {
  let result;
  try {
    result = spawnSync(ffprobeBin(), [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=nb_frames',
      '-show_entries', 'format=duration',
      '-of', 'json',
      outputPath,
    ], { encoding: 'utf-8', timeout: 15000 });
  } catch { return; }
  if (!result || result.error || result.status !== 0 || !result.stdout) return;

  let parsed;
  try { parsed = JSON.parse(result.stdout); } catch { return; }

  const nbFrames = Number(parsed.streams?.[0]?.nb_frames);
  if (Number.isFinite(nbFrames) && nbFrames > 0) {
    if (Math.abs(nbFrames - totalFrames) > 1) {
      process.stderr.write(`  WARNING: output has ${nbFrames} frames but ${totalFrames} were requested; a segment may be incomplete.\n`);
    }
    return;
  }

  const outDuration = Number(parsed.format?.duration);
  if (Number.isFinite(outDuration) && outDuration > 0) {
    const expected = totalFrames / fps;
    if (Math.abs(outDuration - expected) > 1 / fps + 0.001) {
      process.stderr.write(`  WARNING: output duration is ${outDuration.toFixed(3)}s but ${expected.toFixed(3)}s was requested; a segment may be incomplete.\n`);
    }
  }
}

/**
 * Render a video using parallel worker threads.
 *
 * @param {Object} options
 * @param {string} options.workerScript - Path to worker .js file
 * @param {string} options.outputPath - Final output video path
 * @param {number} [options.width=1920] - Frame width (even)
 * @param {number} [options.height=1080] - Frame height (even)
 * @param {number} [options.fps=60] - Framerate (1-240)
 * @param {number} [options.duration=60] - Duration in seconds
 * @param {number} [options.workerCount] - Override auto-detected worker count
 * @param {number} [options.seed=42] - RNG seed for deterministic output
 * @param {string} [options.title='Render'] - Title shown in dashboard
 * @param {string} [options.codec] - Encoder override (e.g. 'libx264', 'h264_nvenc')
 * @param {boolean} [options.useGpu=false] - Auto-select detected GPU encoder for parallel segments
 * @param {number} [options.crf] - CPU quality (0-51)
 * @param {number} [options.cq] - GPU quality (0-51)
 * @param {string} [options.encoderPreset] - Encoder preset override
 * @param {Object} [options.workerData={}] - Extra data passed to each worker
 * @param {boolean} [options.dashboard=true] - Enable live dashboard
 * @param {boolean} [options.autoOpen=true] - Auto-open dashboard in browser
 * @param {number} [options.dashboardPort=8080] - Dashboard starting port
 * @param {number} [options.maxWorkers=8] - Cap for auto worker count
 * @param {number} [options.dashboardLingerMs=30000] - Keep dashboard alive after completion (0 = return immediately)
 * @param {AbortSignal} [options.signal] - AbortSignal for clean cancellation
 * @param {boolean} [options.quiet=false] - Keep stdout byte-clean (status to stderr)
 * @returns {Promise<{ outputPath: string, elapsed: number, totalFrames: number, avgFps: number, codec: string, workers: number }>}
 */
async function renderParallel(options) {
  const {
    workerScript,
    outputPath,
    width = 1920,
    height = 1080,
    fps = 60,
    duration = 60,
    workerCount: requestedWorkers,
    seed = 42,
    title = 'Render',
    codec: requestedCodec,
    useGpu = false,
    crf,
    cq,
    encoderPreset,
    workerData: extraWorkerData = {},
    dashboard = true,
    autoOpen = true,
    dashboardPort = 8080,
    maxWorkers = 8,
    dashboardLingerMs = 30000,
    signal,
    quiet = false,
  } = options;

  // --- Validate inputs ---
  const ffmpegStatus = checkFFmpeg();
  if (!ffmpegStatus.available) {
    throw new Error(ffmpegStatus.error);
  }

  validateResolution(width, height);

  if (width % 2 !== 0 || height % 2 !== 0) {
    throw new Error(
      `Resolution ${width}x${height} must have even width and height for yuv420p encoding. ` +
      `Try ${width - (width % 2)}x${height - (height % 2)}.`
    );
  }

  if (!outputPath || typeof outputPath !== 'string') {
    throw new Error('outputPath is required and must be a string.');
  }

  if (!workerScript || !fs.existsSync(workerScript)) {
    throw new Error(`Worker script not found: ${workerScript}`);
  }

  if (typeof fps !== 'number' || !Number.isFinite(fps) || fps < 1 || fps > 240) {
    throw new Error(`Invalid fps: ${fps}. Must be a finite number between 1 and 240.`);
  }

  if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) {
    throw new Error(`Invalid duration: ${duration}. Must be a positive finite number.`);
  }

  if (typeof dashboardPort !== 'number' || !Number.isInteger(dashboardPort) || dashboardPort < 1 || dashboardPort > 65535) {
    throw new Error(`Invalid dashboardPort: ${dashboardPort}. Must be an integer in 1-65535.`);
  }

  if (signal !== undefined && signal !== null) {
    if (typeof signal.addEventListener !== 'function' || typeof signal.aborted !== 'boolean') {
      throw new Error('Invalid signal: expected an AbortSignal.');
    }
    if (signal.aborted) throw makeAbortError();
  }

  const say = quiet
    ? (line = '') => process.stderr.write(line + '\n')
    : (line = '') => console.log(line);

  // Resolve encoder choice (CPU default for determinism; GPU when requested via useGpu or codec)
  let resolvedCodec = requestedCodec || 'libx264';
  let gpuSessionCap = null;

  if (!requestedCodec && useGpu) {
    const gpu = detectGPU();
    if (gpu.isGpu) {
      resolvedCodec = gpu.h264;
      gpuSessionCap = gpu.maxSessions || 1;
    } else {
      say('  Note: GPU requested but no hardware encoder found; using CPU (libx264).');
    }
  } else if (requestedCodec && isHardwareEncoder(requestedCodec)) {
    const gpu = detectGPU();
    if (gpu.isGpu && gpu.maxSessions > 0) {
      gpuSessionCap = gpu.maxSessions;
    }
  }

  // Guard hardware minimum dimensions (NVENC rejects <145px wide with 0-byte output)
  if (isHardwareEncoder(resolvedCodec) && (width < GPU_MIN_DIMENSION || height < GPU_MIN_DIMENSION)) {
    process.stderr.write(
      `  Warning: ${width}x${height} is below hardware minimum (${GPU_MIN_DIMENSION}px); falling back to libx264.\n`
    );
    resolvedCodec = 'libx264';
    gpuSessionCap = null;
  }

  const totalFrames = computeTotalFrames(fps, duration);
  const effectiveMaxWorkers = gpuSessionCap ? Math.min(maxWorkers, gpuSessionCap) : maxWorkers;
  const auto = getOptimalWorkers({ width, height, maxWorkers: effectiveMaxWorkers });
  const requestedN = Number.isInteger(requestedWorkers) && requestedWorkers > 0 ? requestedWorkers : auto.workers;
  const { workers: numWorkers, framesPerWorker } = planWorkers(totalFrames, requestedN);
  const threadsPerWorker = Math.max(1, Math.floor(auto.cpuCores / numWorkers));

  // Build codecArgs unless caller explicitly provided workerData.codecArgs
  let resolvedCodecArgs = Array.isArray(extraWorkerData.codecArgs) && extraWorkerData.codecArgs.length > 0
    ? extraWorkerData.codecArgs
    : null;

  if (!resolvedCodecArgs && (requestedCodec || useGpu || crf !== undefined || cq !== undefined || encoderPreset !== undefined)) {
    resolvedCodecArgs = getCodecArgs(resolvedCodec, {
      crf: crf ?? 20,
      cq: cq ?? crf ?? 20,
      preset: encoderPreset,
      threads: isHardwareEncoder(resolvedCodec) ? undefined : threadsPerWorker,
    });
  }

  // Ensure output directory exists
  const outputDir = path.dirname(path.resolve(outputPath));
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

  sweepStaleTempDirs(outputDir);
  const tempDir = path.join(outputDir, `.parallel-temp-${crypto.randomBytes(4).toString('hex')}`);
  if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });

  if (quiet) {
    process.stderr.write(
      `  ffmpeg-render-pro: ${totalFrames.toLocaleString()} frames (${duration}s @ ${fps}fps, ${width}x${height}), ${numWorkers} workers [${resolvedCodec}] -> ${outputPath}\n`
    );
  } else {
    console.log('');
    console.log('='.repeat(60));
    console.log(`  ffmpeg-render-pro - ${numWorkers} workers`);
    console.log('='.repeat(60));
    console.log(`  Title:         ${title}`);
    console.log(`  Total frames:  ${totalFrames.toLocaleString()} (${duration}s @ ${fps}fps)`);
    console.log(`  Resolution:    ${width}x${height} (${auto.tier})`);
    console.log(`  Encoder:       ${resolvedCodec}${!isHardwareEncoder(resolvedCodec) ? ` (${threadsPerWorker} threads/worker)` : ''}`);
    console.log(`  Per worker:    ~${framesPerWorker.toLocaleString()} frames`);
    console.log(`  System:        ${auto.cpuCores} cores, ${auto.totalRamMB}MB RAM`);
    console.log(`  ffmpeg:        ${ffmpegStatus.version}`);
    console.log(`  Temp dir:      ${tempDir}`);
    console.log('='.repeat(60));
    console.log('');
  }

  const progress = new ProgressTracker({
    numWorkers,
    totalFrames,
    framesPerWorker,
    outputDir,
    title,
    resolution: `${width}x${height}`,
    terminalStream: quiet ? null : process.stdout,
  });

  let dashboardHandle = null;
  if (dashboard) {
    progress.setPhase('initializing', `Setting up ${numWorkers} workers...`);
    progress.start();
    try {
      dashboardHandle = await startDashboard({
        dir: outputDir,
        port: dashboardPort,
        autoOpen,
        silent: quiet,
      });
      if (quiet && dashboardHandle) say(`  Dashboard: ${dashboardHandle.url}`);
    } catch (err) {
      say(`  Warning: could not start dashboard: ${err.message}`);
    }
  }

  const startTime = Date.now();
  const segmentPaths = [];
  const liveWorkers = new Map();

  const renderingWorkers = new Set();
  const forwardingWorkers = new Set();
  const doneWorkers = new Set();

  let cleanedUp = false;

  async function cleanup() {
    if (cleanedUp) return;
    cleanedUp = true;
    say('\n  Shutting down gracefully...');
    progress.stop();
    await Promise.allSettled([...liveWorkers.values()].map((w) => w.terminate()));
    liveWorkers.clear();
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }

  const onSignal = (exitCode) => {
    cleanedUp = true;
    say('\n  Shutting down gracefully...');
    progress.stop();
    if (dashboardHandle) dashboardHandle.stop().catch(() => {});
    for (const w of liveWorkers.values()) {
      try { w.terminate(); } catch {}
    }
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    process.exit(exitCode);
  };

  const onSigint = () => onSignal(130);
  const onSigterm = () => onSignal(143);
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  const removeSignalHandlers = () => {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
  };

  let onAbort = null;
  let abortPromise = null;
  if (signal) {
    abortPromise = new Promise((_, reject) => {
      onAbort = () => reject(makeAbortError());
      signal.addEventListener('abort', onAbort, { once: true });
    });
    abortPromise.catch(() => {});
  }

  const spawnAttempt = (index, startFrame, endFrame, segmentPath) => new Promise((resolve, reject) => {
    const worker = new Worker(workerScript, {
      workerData: {
        ...extraWorkerData,
        ...(resolvedCodecArgs ? { codecArgs: resolvedCodecArgs } : {}),
        threads: extraWorkerData.threads ?? threadsPerWorker,
        faststart: extraWorkerData.faststart ?? false,
        width, height, fps, seed,
        startFrame, endFrame, segmentPath,
        workerId: index, totalFrames, duration,
      },
    });
    liveWorkers.set(index, worker);

    worker.on('message', (msg) => {
      if (msg.type === 'progress') {
        if (!renderingWorkers.has(msg.workerId)) {
          renderingWorkers.add(msg.workerId);
          if (renderingWorkers.size === 1) {
            progress.setPhase('rendering', `Rendering ${totalFrames.toLocaleString()} frames across ${numWorkers} workers...`);
          }
        }
        progress.updateWorker(msg.workerId, {
          pct: parseFloat(msg.pct) || 0,
          fps: parseFloat(msg.fps) || 0,
          frame: msg.frame || 0,
          eta: parseFloat(msg.eta) || 0,
          status: 'rendering',
        });
      } else if (msg.type === 'fast-forward-start') {
        forwardingWorkers.add(msg.workerId);
        progress.updateWorker(msg.workerId, { status: 'fast-forward' });
        progress.setPhase('fast-forward', `Fast-forwarding worker state (${forwardingWorkers.size}/${numWorkers} workers)...`);
      } else if (msg.type === 'log') {
        if (msg.msg && msg.msg.includes('Fast-forward')) {
          forwardingWorkers.add(msg.workerId);
          progress.updateWorker(msg.workerId, { status: 'fast-forward' });
          progress.setPhase('fast-forward', `Fast-forwarding worker state (${forwardingWorkers.size}/${numWorkers} workers)...`);
        }
      } else if (msg.type === 'done') {
        doneWorkers.add(msg.workerId);
        progress.workerDone(msg.workerId);
        liveWorkers.delete(index);
        resolve(msg);
      } else if (msg.type === 'error') {
        liveWorkers.delete(index);
        reject(new Error(`Worker ${msg.workerId} failed: ${msg.error}`));
      }
    });

    worker.on('error', (err) => {
      liveWorkers.delete(index);
      reject(new Error(`Worker ${index} error: ${err.message}`));
    });

    worker.on('exit', (code) => {
      liveWorkers.delete(index);
      if (!doneWorkers.has(index)) {
        if (code === 0 || code === null) {
          resolve({ type: 'done', workerId: index, implicit: true });
        } else {
          reject(new Error(`Worker ${index} exited with code ${code}`));
        }
      }
    });
  });

  const runWorker = (index, startFrame, endFrame, segmentPath) =>
    spawnAttempt(index, startFrame, endFrame, segmentPath).catch((err) => {
      if (cleanedUp || (signal && signal.aborted)) throw err;
      const firstLine = String(err.message).split('\n')[0];
      process.stderr.write(`  Warning: worker ${index} failed on attempt 1 (${firstLine}); retrying once\n`);
      const retryPath = segmentPath.replace(/\.mp4$/, '-retry.mp4');
      segmentPaths[index] = retryPath;
      // Reset tracking sets and progress entry cleanly before attempt 2.
      renderingWorkers.delete(index);
      forwardingWorkers.delete(index);
      doneWorkers.delete(index);
      progress.updateWorker(index, { pct: 0, fps: 0, frame: 0, eta: 0, status: 'waiting', done: false });
      return spawnAttempt(index, startFrame, endFrame, retryPath).catch((retryErr) => {
        progress.updateWorker(index, { status: 'error' });
        throw retryErr;
      });
    });

  progress.setPhase('spawning', `Launching ${numWorkers} worker threads...`);
  const workerPromises = [];
  for (let i = 0; i < numWorkers; i++) {
    const startFrame = i * framesPerWorker;
    const endFrame = Math.min(startFrame + framesPerWorker, totalFrames);
    if (startFrame >= totalFrames) break;

    const segmentPath = path.join(tempDir, `segment-${String(i).padStart(3, '0')}.mp4`);
    segmentPaths.push(segmentPath);
    workerPromises.push(runWorker(i, startFrame, endFrame, segmentPath));
  }

  try {
    const allWorkers = Promise.all(workerPromises);
    await (abortPromise ? Promise.race([allWorkers, abortPromise]) : allWorkers);
    progress.stop();

    const renderTime = ((Date.now() - startTime) / 1000).toFixed(1);
    say('');
    say(`  All ${numWorkers} workers done in ${renderTime}s. Concatenating...`);

    progress.setPhase('concatenating', `Joining ${numWorkers} segments with stream copy...`);
    await concatSegments(segmentPaths, outputPath, { validate: false });

    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}

    verifyOutput(outputPath, totalFrames, fps);

    const elapsed = (Date.now() - startTime) / 1000;
    const minutes = (elapsed / 60).toFixed(1);
    progress.setPhase('complete', `Done! ${totalFrames.toLocaleString()} frames in ${elapsed.toFixed(1)}s (${minutes}min)`);
    say(`  Render complete: ${totalFrames.toLocaleString()} frames in ${elapsed.toFixed(1)}s (${minutes}min)`);
    say(`  Output: ${outputPath}`);

    if (dashboardHandle) {
      if (dashboardLingerMs > 0) {
        setTimeout(() => {
          dashboardHandle.stop().catch(() => {});
        }, dashboardLingerMs);
      } else {
        dashboardHandle.stop().catch(() => {});
      }
    }

    return {
      outputPath,
      elapsed,
      totalFrames,
      avgFps: elapsed > 0 ? totalFrames / elapsed : 0,
      codec: resolvedCodec,
      workers: numWorkers,
    };

  } catch (err) {
    if (typeof progress.fail === 'function') progress.fail(err);
    await cleanup();
    if (dashboardHandle) {
      if (dashboardLingerMs > 0) {
        setTimeout(() => {
          dashboardHandle.stop().catch(() => {});
        }, dashboardLingerMs);
      } else {
        dashboardHandle.stop().catch(() => {});
      }
    }
    throw err;
  } finally {
    removeSignalHandlers();
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

module.exports = { renderParallel, sweepStaleTempDirs };
