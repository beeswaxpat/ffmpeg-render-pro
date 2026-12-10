/**
 * Video Processor - Parallel video filter, speed, and optical-flow engine
 *
 * Splits an input video into N parallel time chunks (with automatic overlap
 * and exact trim when optical-flow minterpolate is active so boundaries never
 * glitch), runs ffmpeg workers in parallel using GPU or CPU encoding, reports
 * live progress to the dashboard, and stream-copy concats the result.
 *
 * Pre-scaling ALWAYS runs before heavy filters (minterpolate, color grading).
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { ffmpegBin } = require('./ffmpeg-bin');
const {
  checkFFmpeg,
  validateResolution,
  detectGPU,
  getEncoderIO,
  isHardwareEncoder,
  BT709_COLOR_ARGS,
  GPU_MIN_DIMENSION,
} = require('./gpu-detect');
const { getOptimalWorkers } = require('./config');
const { concatSegments } = require('./concat');
const { PRESETS: COLOR_PRESETS, buildLutFilter } = require('./color-grade');
const { ProgressTracker } = require('./progress');
const { startDashboard } = require('./dashboard-server');
const { probeMedia, killProcessTree } = require('./probe');
const { sweepStaleTempDirs } = require('./parallel-renderer');

const STDERR_CAP = 8192;

function makeAbortError() {
  const err = new Error('Video processing aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * Build a pre-scale filter string for target width/height and fit mode.
 * Always produces exact even dimensions using Lanczos scaling.
 */
function buildScaleFilter(width, height, fit = 'cover') {
  if (!width || !height) return null;
  switch (fit) {
    case 'contain':
      return `scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black`;
    case 'stretch':
      return `scale=${width}:${height}:flags=lanczos`;
    case 'cover':
    default:
      return `scale=${width}:${height}:force_original_aspect_ratio=increase:flags=lanczos,crop=${width}:${height}`;
  }
}

/**
 * Build the video filter chain for a single segment.
 * Rule: preFilter -> pre-scale -> speed (setpts) -> minterpolate -> LUT -> grade/filter -> trim overlap -> encoder upload filter.
 */
function buildSegmentFilter({
  preFilter,
  width,
  height,
  fit,
  scaleAfterInterpolate = false,
  padTailSourceSec = 0,
  ptsFactor,
  outFps,
  interpolate,
  lutPath,
  lutType,
  gradePreset,
  filter,
  trimStartOut,
  trimDurationOut,
  encoderFilter,
}) {
  const chain = [];

  if (preFilter) chain.push(preFilter);

  const scaleFilter = buildScaleFilter(width, height, fit);
  // Pre-scale BEFORE minterpolate when downscaling (saves huge CPU),
  // but scale AFTER minterpolate when upscaling so optical flow runs on fewer pixels.
  if (scaleFilter && !scaleAfterInterpolate) chain.push(scaleFilter);

  // Normalize timestamps to 0 before setpts/minterpolate so trim math is exact.
  chain.push('setpts=PTS-STARTPTS');

  // minterpolate only generates frames between input timestamps (never past the
  // last source frame). Cloning 1 source frame at the tail of the final chunk
  // lets stretched timelapses reach the full requested targetDuration.
  if (padTailSourceSec > 0) {
    chain.push(`tpad=stop_mode=clone:stop_duration=${padTailSourceSec.toFixed(6)}`);
  }

  if (ptsFactor && Math.abs(ptsFactor - 1) > 1e-6) {
    chain.push(`setpts=${ptsFactor.toFixed(6)}*PTS`);
  }

  if (interpolate === 'mci' || interpolate === true) {
    chain.push(`minterpolate=fps=${outFps}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1`);
  } else if (interpolate === 'blend') {
    chain.push(`minterpolate=fps=${outFps}:mi_mode=blend`);
  } else if (outFps) {
    chain.push(`fps=${outFps}`);
  }

  if (scaleFilter && scaleAfterInterpolate) chain.push(scaleFilter);

  if (lutPath) chain.push(buildLutFilter(lutPath, lutType));
  if (gradePreset && COLOR_PRESETS[gradePreset]) chain.push(COLOR_PRESETS[gradePreset]);
  if (filter) chain.push(filter);

  if (trimStartOut > 0.0001 || trimDurationOut > 0) {
    const startPart = trimStartOut > 0.0001 ? `start=${trimStartOut.toFixed(6)}:` : '';
    const durPart = trimDurationOut > 0 ? `duration=${trimDurationOut.toFixed(6)}` : '';
    chain.push(`trim=${startPart}${durPart}`.replace(/:$/, ''));
    chain.push('setpts=PTS-STARTPTS');
  }

  if (encoderFilter) chain.push(encoderFilter);
  return chain.join(',');
}

/**
 * Run one ffmpeg segment job and stream real-time progress from `-progress pipe:1`.
 */
function runSegmentJob({
  workerId,
  inputPath,
  segmentPath,
  seekIn,
  readDurIn,
  vf,
  af,
  outFps,
  expectedOutDuration,
  codec,
  crf,
  cq,
  encoderPreset,
  threads,
  keepAudio,
  colorTags,
  onProgress,
  signal,
  activeProcs,
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(makeAbortError());

    const io = getEncoderIO(codec, { crf, cq, preset: encoderPreset, threads });
    // Keep -ss and -t BEFORE -i so both always operate in INPUT time (never
    // truncating a stretched/slowed output stream).
    const args = [
      '-nostdin', '-y',
      ...io.inputArgs,
      ...(seekIn > 0 ? ['-ss', seekIn.toFixed(6)] : []),
      ...(readDurIn > 0 ? ['-t', readDurIn.toFixed(6)] : []),
      '-i', inputPath,
      '-vf', vf,
      '-r', String(outFps),
      '-fps_mode', 'cfr',
      ...io.outputArgs,
      '-pix_fmt', 'yuv420p',
      ...(colorTags ? BT709_COLOR_ARGS : []),
      ...(keepAudio ? [
        '-map', '0:v:0', '-map', '0:a?',
        ...(af ? ['-af', af] : []),
        '-c:a', 'aac', '-b:a', '320k',
      ] : ['-an']),
      '-progress', 'pipe:1',
      '-nostats',
      segmentPath,
    ];

    const proc = spawn(ffmpegBin(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
    activeProcs.set(workerId, proc);

    let stderr = '';
    let progressBuf = '';
    let curFrame = 0;
    let curFps = 0;
    let outTimeSec = 0;
    const started = Date.now();
    const expectedFrames = Math.max(1, Math.round(expectedOutDuration * outFps));

    proc.stdout.on('data', (chunk) => {
      progressBuf += chunk.toString();
      let nl;
      while ((nl = progressBuf.indexOf('\n')) !== -1) {
        const line = progressBuf.slice(0, nl).trim();
        progressBuf = progressBuf.slice(nl + 1);
        const eq = line.indexOf('=');
        if (eq === -1) continue;
        const k = line.slice(0, eq);
        const v = line.slice(eq + 1);
        if (k === 'frame') {
          const n = parseInt(v, 10);
          if (Number.isFinite(n)) curFrame = n;
        } else if (k === 'fps') {
          const n = parseFloat(v);
          if (Number.isFinite(n)) curFps = n;
        } else if (k === 'out_time_us' || k === 'out_time_ms') {
          const n = parseInt(v, 10);
          if (Number.isFinite(n) && n >= 0) outTimeSec = n / 1_000_000;
        } else if (k === 'progress') {
          const pct = Math.min(99.9, expectedOutDuration > 0 ? (outTimeSec / expectedOutDuration) * 100 : (curFrame / expectedFrames) * 100);
          const elapsed = (Date.now() - started) / 1000;
          const effFps = curFps > 0 ? curFps : (elapsed > 0 ? curFrame / elapsed : 0);
          const eta = effFps > 0 ? Math.max(0, (expectedFrames - curFrame) / effFps) : 0;
          onProgress({ workerId, pct, fps: effFps, frame: Math.min(expectedFrames, curFrame), eta });
        }
      }
    });

    proc.stderr.on('data', (c) => {
      stderr += c.toString();
      if (stderr.length > STDERR_CAP) stderr = stderr.slice(-STDERR_CAP);
    });

    const onAbort = () => {
      killProcessTree(proc);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      activeProcs.delete(workerId);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    proc.on('error', (err) => {
      cleanup();
      reject(new Error(`Worker ${workerId} spawn error: ${err.message}`));
    });

    proc.on('close', (code) => {
      cleanup();
      if (signal?.aborted) return reject(makeAbortError());
      if (code === 0) {
        onProgress({ workerId, pct: 100, fps: curFps, frame: expectedFrames, eta: 0, done: true });
        resolve();
      } else {
        reject(new Error(`Worker ${workerId} failed (code ${code}): ${stderr.slice(-500)}`));
      }
    });
  });
}

/**
 * Process an existing video file in parallel chunks with optional scaling,
 * speed/timelapse adjustment, optical-flow minterpolate, LUTs, and color grades.
 *
 * @param {Object} options
 * @param {string} options.inputPath - Source video file
 * @param {string} options.outputPath - Output MP4 path
 * @param {number} [options.start=0] - Source start time in seconds
 * @param {number} [options.duration] - Source duration in seconds (default: rest of video)
 * @param {number} [options.targetDuration] - Target output duration in seconds (auto-computes speed factor)
 * @param {number} [options.speed] - Playback speed multiplier (0.5 = 2x slower, 2 = 2x faster)
 * @param {number} [options.width] - Target width (even; omit to keep source width)
 * @param {number} [options.height] - Target height (even; omit to keep source height)
 * @param {'cover'|'contain'|'stretch'} [options.fit='cover'] - Aspect fit mode when resizing
 * @param {number} [options.fps] - Output framerate (default: source fps)
 * @param {false|'mci'|'blend'} [options.interpolate=false] - Optical-flow or frame-blend interpolation
 * @param {string} [options.preset] - Color grade preset name
 * @param {string} [options.lutPath] - Path to a .cube LUT file
 * @param {'1d'|'3d'} [options.lutType] - Force lut1d or lut3d
 * @param {string} [options.preFilter] - Filter applied BEFORE scaling and interpolation (e.g. pad/crop)
 * @param {string} [options.filter] - Filter applied AFTER interpolation (e.g. drawtext/eq)
 * @param {string} [options.codec='auto'] - 'auto' (GPU if available), 'libx264', 'h264_nvenc', etc.
 * @param {boolean} [options.useGpu=true] - Allow GPU encoding when codec is 'auto'
 * @param {number} [options.crf=18] - CPU quality (0-51)
 * @param {number} [options.cq=18] - GPU quality (0-51)
 * @param {string} [options.encoderPreset] - Encoder preset override
 * @param {number} [options.workers] - Parallel chunk count (auto-detected if omitted)
 * @param {number} [options.maxWorkers=8] - Cap for auto worker count
 * @param {number} [options.overlapSeconds] - Overlap per chunk for minterpolate (default 0.5 when interpolating, else 0)
 * @param {boolean} [options.keepAudio] - Keep source audio (default false when speed/interpolate changes)
 * @param {boolean} [options.colorTags=true] - Tag BT.709 limited range
 * @param {boolean} [options.dashboard=true] - Live progress dashboard
 * @param {boolean} [options.autoOpen=true] - Auto-open dashboard in browser
 * @param {number} [options.dashboardPort=8080]
 * @param {number} [options.dashboardLingerMs=0]
 * @param {string} [options.title]
 * @param {boolean} [options.quiet=false]
 * @param {AbortSignal} [options.signal]
 */
async function processVideo(options) {
  const {
    inputPath,
    outputPath,
    start = 0,
    duration: requestedSrcDuration,
    targetDuration,
    speed,
    width: requestedWidth,
    height: requestedHeight,
    fit = 'cover',
    fps: requestedFps,
    interpolate = false,
    preset,
    lutPath,
    lutType,
    preFilter,
    filter,
    codec = 'auto',
    useGpu = true,
    crf = 18,
    cq = 18,
    encoderPreset,
    workers: requestedWorkers,
    maxWorkers = 8,
    overlapSeconds,
    keepAudio: requestedKeepAudio,
    colorTags = true,
    dashboard = true,
    autoOpen = true,
    dashboardPort = 8080,
    dashboardLingerMs = 0,
    title,
    quiet = false,
    signal,
  } = options;

  const ff = checkFFmpeg();
  if (!ff.available) throw new Error(ff.error);

  if (!inputPath || typeof inputPath !== 'string' || !fs.existsSync(inputPath)) {
    throw new Error(`processVideo: input file not found: ${inputPath}`);
  }
  if (!outputPath || typeof outputPath !== 'string') {
    throw new Error('processVideo: outputPath is required and must be a string.');
  }
  if (lutPath && !fs.existsSync(lutPath)) {
    throw new Error(`processVideo: LUT file not found: ${lutPath}`);
  }
  if (preset && !COLOR_PRESETS[preset]) {
    throw new Error(`processVideo: unknown color preset "${preset}". Available: ${Object.keys(COLOR_PRESETS).join(', ')}`);
  }
  if (signal?.aborted) throw makeAbortError();

  const say = quiet
    ? (line = '') => process.stderr.write(line + '\n')
    : (line = '') => console.log(line);

  const info = await probeMedia(inputPath);
  if (!info.video) throw new Error(`processVideo: no video stream found in ${inputPath}`);

  const srcDurationTotal = info.duration;
  const srcStart = Math.max(0, Number(start) || 0);
  const maxAvail = Math.max(0, srcDurationTotal - srcStart);
  const srcDuration = requestedSrcDuration !== undefined
    ? Math.min(maxAvail, Number(requestedSrcDuration))
    : maxAvail;

  if (!Number.isFinite(srcDuration) || srcDuration <= 0.05) {
    throw new Error(`processVideo: invalid clip duration (${srcDuration}s) from ${inputPath} starting at ${srcStart}s.`);
  }

  const outWidth = requestedWidth || info.video.width;
  const outHeight = requestedHeight || info.video.height;
  validateResolution(outWidth, outHeight);
  if (outWidth % 2 !== 0 || outHeight % 2 !== 0) {
    throw new Error(`Resolution ${outWidth}x${outHeight} must be even for yuv420p encoding.`);
  }

  const srcFps = info.video.fps || 30;
  const outFps = requestedFps || Math.round(srcFps);

  // Speed factor -> PTS multiplier (>1 slows down, <1 speeds up)
  let ptsFactor = 1;
  if (targetDuration !== undefined && Number(targetDuration) > 0) {
    ptsFactor = Number(targetDuration) / srcDuration;
  } else if (speed !== undefined && Number(speed) > 0) {
    ptsFactor = 1 / Number(speed);
  }
  const outDuration = srcDuration * ptsFactor;
  const totalOutFrames = Math.max(1, Math.round(outDuration * outFps));

  // Audio can only be kept cleanly when speed is unchanged and source has audio
  const speedChanged = Math.abs(ptsFactor - 1) > 1e-4;
  const keepAudio = requestedKeepAudio !== undefined
    ? Boolean(requestedKeepAudio && info.audio && !speedChanged)
    : Boolean(info.audio && !speedChanged && !interpolate);

  // Resolve encoder
  let resolvedCodec = codec;
  let gpuSessionCap = null;
  if (codec === 'auto') {
    if (useGpu) {
      const gpu = detectGPU();
      if (gpu.isGpu) {
        resolvedCodec = gpu.h264;
        gpuSessionCap = gpu.maxSessions || 1;
      } else {
        resolvedCodec = 'libx264';
      }
    } else {
      resolvedCodec = 'libx264';
    }
  } else if (isHardwareEncoder(codec)) {
    const gpu = detectGPU();
    if (gpu.isGpu && gpu.maxSessions > 0) gpuSessionCap = gpu.maxSessions;
  }

  if (isHardwareEncoder(resolvedCodec) && (outWidth < GPU_MIN_DIMENSION || outHeight < GPU_MIN_DIMENSION)) {
    resolvedCodec = 'libx264';
    gpuSessionCap = null;
  }

  // Decide parallel worker count. Avoid splitting tiny clips (< 4s output) unless requested.
  const cap = gpuSessionCap ? Math.min(maxWorkers, gpuSessionCap) : maxWorkers;
  const auto = getOptimalWorkers({ width: outWidth, height: outHeight, maxWorkers: cap });
  let numWorkers;
  if (Number.isInteger(requestedWorkers) && requestedWorkers > 0) {
    numWorkers = requestedWorkers;
  } else if (outDuration < 4 && !interpolate) {
    numWorkers = 1;
  } else {
    // Ensure each worker gets at least 1 second of output
    numWorkers = Math.max(1, Math.min(auto.workers, Math.floor(outDuration)));
  }

  const threadsPerWorker = Math.max(1, Math.floor(auto.cpuCores / numWorkers));
  const overlapIn = overlapSeconds !== undefined
    ? Math.max(0, Number(overlapSeconds))
    : (interpolate && numWorkers > 1 ? Math.min(0.5, srcDuration / (numWorkers * 4)) : 0);

  const outputDir = path.dirname(path.resolve(outputPath));
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
  sweepStaleTempDirs(outputDir);
  const tempDir = path.join(outputDir, `.parallel-temp-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(tempDir, { recursive: true });

  const jobTitle = title || path.basename(outputPath, path.extname(outputPath));
  say(`  ffmpeg-render-pro process: ${path.basename(inputPath)} -> ${path.basename(outputPath)}`);
  say(`    ${outWidth}x${outHeight} @ ${outFps}fps | ${outDuration.toFixed(1)}s | ${numWorkers} worker(s) | ${resolvedCodec}${interpolate ? ` | interpolate=${interpolate}` : ''}`);

  const progress = new ProgressTracker({
    numWorkers,
    totalFrames: totalOutFrames,
    framesPerWorker: Math.ceil(totalOutFrames / numWorkers),
    outputDir,
    title: jobTitle,
    resolution: `${outWidth}x${outHeight}`,
    terminalStream: quiet ? null : process.stdout,
  });

  let dashboardHandle = null;
  if (dashboard) {
    progress.setPhase('rendering', `Processing ${path.basename(inputPath)} across ${numWorkers} workers...`);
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
  const activeProcs = new Map();
  const segmentPaths = [];
  const io = getEncoderIO(resolvedCodec, { crf, cq, preset: encoderPreset });

  const killAll = () => {
    for (const proc of activeProcs.values()) {
      killProcessTree(proc);
    }
    activeProcs.clear();
  };

  try {
    const chunkSrcDur = srcDuration / numWorkers;
    const jobs = [];
    const srcPixels = (info.video.width || 0) * (info.video.height || 0);
    const outPixels = outWidth * outHeight;
    // Only pre-scale before minterpolate when downscaling; when upscaling,
    // interpolate at the smaller source size first and scale up after (~2x faster).
    const scaleAfterInterpolate = Boolean(interpolate && requestedWidth && requestedHeight && srcPixels > 0 && outPixels > srcPixels && !preFilter);
    // Feed at least 3 extra source frames past each chunk boundary when interpolating
    // so minterpolate always generates frames all the way to the exact trim cut.
    const interpSafetyPad = interpolate ? Math.max(0.15, 3 / srcFps) : 0;

    for (let i = 0; i < numWorkers; i++) {
      const segPath = path.join(tempDir, `segment-${String(i).padStart(3, '0')}.mp4`);
      segmentPaths.push(segPath);

      const segSrcStart = srcStart + i * chunkSrcDur;
      const segSrcEnd = i === numWorkers - 1 ? srcStart + srcDuration : segSrcStart + chunkSrcDur;
      const segSrcDur = segSrcEnd - segSrcStart;

      const padBefore = i > 0 ? Math.min(overlapIn, segSrcStart - srcStart) : 0;
      const desiredAfter = i < numWorkers - 1 ? Math.max(overlapIn, interpSafetyPad) : 0;
      const padAfter = i < numWorkers - 1 ? Math.min(desiredAfter, (srcStart + srcDuration) - segSrcEnd) : 0;
      const seekIn = segSrcStart - padBefore;
      const readDurIn = segSrcDur + padBefore + padAfter;

      const trimStartOut = padBefore * ptsFactor;
      const expectedOutDuration = segSrcDur * ptsFactor;
      const padTailSourceSec = (interpolate && i === numWorkers - 1) ? (2 / srcFps) : 0;

      const vf = buildSegmentFilter({
        preFilter,
        width: requestedWidth ? outWidth : null,
        height: requestedHeight ? outHeight : null,
        fit,
        scaleAfterInterpolate,
        padTailSourceSec,
        ptsFactor,
        outFps,
        interpolate,
        lutPath,
        lutType,
        gradePreset: preset,
        filter,
        trimStartOut: numWorkers > 1 ? trimStartOut : 0,
        trimDurationOut: numWorkers > 1 ? expectedOutDuration : (targetDuration ? outDuration : 0),
        encoderFilter: io.filter,
      });

      const af = keepAudio && numWorkers > 1
        ? `atrim=start=${trimStartOut.toFixed(6)}:duration=${expectedOutDuration.toFixed(6)},asetpts=PTS-STARTPTS`
        : null;

      const runWithRetry = async () => {
        const execJob = (targetSeg) => runSegmentJob({
          workerId: i,
          inputPath,
          segmentPath: targetSeg,
          seekIn,
          readDurIn,
          vf,
          af,
          outFps,
          expectedOutDuration,
          codec: resolvedCodec,
          crf,
          cq,
          encoderPreset,
          threads: isHardwareEncoder(resolvedCodec) ? undefined : threadsPerWorker,
          keepAudio,
          colorTags,
          signal,
          activeProcs,
          onProgress: (p) => {
            progress.updateWorker(i, {
              pct: p.pct,
              fps: p.fps,
              frame: p.frame,
              eta: p.eta,
              status: p.done ? 'done' : 'rendering',
              done: Boolean(p.done),
            });
          },
        });

        try {
          await execJob(segPath);
        } catch (err) {
          if (signal?.aborted) throw err;
          process.stderr.write(`  Warning: process worker ${i} failed on attempt 1 (${String(err.message).split('\n')[0]}); retrying once\n`);
          const retrySeg = segPath.replace(/\.mp4$/, '-retry.mp4');
          segmentPaths[i] = retrySeg;
          progress.updateWorker(i, { pct: 0, fps: 0, frame: 0, eta: 0, status: 'waiting', done: false });
          await execJob(retrySeg);
        }
      };

      jobs.push(runWithRetry());
    }

    await Promise.all(jobs);
    progress.stop();

    progress.setPhase('concatenating', `Joining ${numWorkers} processed segments with stream copy...`);
    await concatSegments(segmentPaths, outputPath, { validate: false });
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}

    const elapsed = (Date.now() - startTime) / 1000;
    progress.setPhase('complete', `Done! ${outDuration.toFixed(1)}s processed in ${elapsed.toFixed(1)}s`);
    say(`  Process complete in ${elapsed.toFixed(1)}s -> ${outputPath}`);

    if (dashboardHandle) {
      if (dashboardLingerMs > 0) setTimeout(() => dashboardHandle.stop().catch(() => {}), dashboardLingerMs);
      else dashboardHandle.stop().catch(() => {});
    }

    return {
      outputPath: path.resolve(outputPath),
      elapsed,
      workers: numWorkers,
      codec: resolvedCodec,
      width: outWidth,
      height: outHeight,
      fps: outFps,
      duration: outDuration,
      speedFactor: 1 / ptsFactor,
    };
  } catch (err) {
    killAll();
    progress.fail(err);
    progress.stop();
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    if (dashboardHandle) {
      if (dashboardLingerMs > 0) setTimeout(() => dashboardHandle.stop().catch(() => {}), dashboardLingerMs);
      else dashboardHandle.stop().catch(() => {});
    }
    throw err;
  }
}

module.exports = { processVideo, buildScaleFilter, buildSegmentFilter };
