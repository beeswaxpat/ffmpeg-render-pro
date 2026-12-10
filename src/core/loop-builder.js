/**
 * Seamless Loop Builder - Turn a recording into a long-form seamless loop
 *
 * Built for 1-hour and 8-hour ambient/sleep videos:
 *   1. Encodes ONE seamless loop master by crossfading the clip's opening
 *      N seconds onto its tail (xfade + acrossfade) so the wrap-around has
 *      zero jump cut or audio click.
 *   2. Repeats that master via instant stream-copy concat (-c copy) to reach
 *      targetDuration in seconds instead of hours.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { ffmpegBin } = require('./ffmpeg-bin');
const {
  checkFFmpeg,
  detectGPU,
  getEncoderIO,
  isHardwareEncoder,
  BT709_COLOR_ARGS,
  GPU_MIN_DIMENSION,
} = require('./gpu-detect');
const { probeMedia, toForwardSlashes, killProcessTree } = require('./probe');

const STDERR_CAP = 8192;

function runFfmpeg(args, { signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('Loop build aborted');
      err.name = 'AbortError';
      return reject(err);
    }
    const proc = spawn(ffmpegBin(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (c) => {
      stderr += c.toString();
      if (stderr.length > STDERR_CAP) stderr = stderr.slice(-STDERR_CAP);
    });
    const onAbort = () => { killProcessTree(proc); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    proc.on('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(new Error(`buildLoop spawn error: ${err.message}`));
    });
    proc.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        const err = new Error('Loop build aborted');
        err.name = 'AbortError';
        return reject(err);
      }
      if (code === 0) resolve();
      else reject(new Error(`buildLoop ffmpeg failed (code ${code})\n${stderr.slice(-500)}`));
    });
  });
}

/**
 * Build a seamless long-form looped video from a source clip.
 *
 * @param {Object} options
 * @param {string} options.inputPath - Source video file
 * @param {string} options.outputPath - Final output MP4 path
 * @param {number} options.targetDuration - Desired total duration in seconds (e.g. 3600 for 1h, 28800 for 8h)
 * @param {number} [options.crossfade=2] - Crossfade duration in seconds at the loop boundary (0 disables crossfade)
 * @param {string} [options.transition='fade'] - ffmpeg xfade transition name (default 'fade')
 * @param {string} [options.codec='auto'] - 'auto' (GPU if available), 'libx264', 'h264_nvenc', etc.
 * @param {number} [options.crf=19] - CPU quality (0-51)
 * @param {number} [options.cq=19] - GPU quality (0-51)
 * @param {string} [options.encoderPreset] - Encoder preset override
 * @param {number} [options.audioBitrate=320] - Audio bitrate in kbps
 * @param {boolean} [options.keepAudio] - Keep audio if present (default true)
 * @param {boolean} [options.colorTags=true] - Tag output stream BT.709 limited range
 * @param {AbortSignal} [options.signal]
 */
async function buildLoop(options) {
  const {
    inputPath,
    outputPath,
    targetDuration,
    crossfade = 2,
    transition = 'fade',
    codec = 'auto',
    crf = 19,
    cq = 19,
    encoderPreset,
    audioBitrate = 320,
    keepAudio: requestedKeepAudio,
    colorTags = true,
    signal,
  } = options;

  const ff = checkFFmpeg();
  if (!ff.available) throw new Error(ff.error);

  if (!inputPath || typeof inputPath !== 'string' || !fs.existsSync(inputPath)) {
    throw new Error(`buildLoop: input file not found: ${inputPath}`);
  }
  if (!outputPath || typeof outputPath !== 'string') {
    throw new Error('buildLoop: outputPath is required and must be a string.');
  }
  if (typeof targetDuration !== 'number' || !Number.isFinite(targetDuration) || targetDuration <= 0) {
    throw new Error(`buildLoop: invalid targetDuration: ${targetDuration}. Must be a positive number of seconds.`);
  }

  const info = await probeMedia(inputPath);
  if (!info.video || info.duration <= 0) {
    throw new Error(`buildLoop: could not read video stream/duration from ${inputPath}`);
  }

  const hasAudio = Boolean(info.audio) && requestedKeepAudio !== false;
  const vDur = info.video.duration || info.duration;
  const aDur = hasAudio ? (info.audio.duration || info.duration) : vDur;
  const srcFps = info.video.fps || 30;
  // Lock usable source duration to the shorter stream snapped to whole video frames
  // so repeated stream-copy loops never accumulate A/V drift over multi-hour renders.
  const rawSrcDur = hasAudio ? Math.min(vDur, aDur) : vDur;
  const srcDur = Math.max(1 / srcFps, Math.floor(rawSrcDur * srcFps) / srcFps);

  // Clamp crossfade safely below 1/3 of the source clip, snapped to whole video frames.
  const rawCf = crossfade > 0 ? Math.min(crossfade, Math.max(0, srcDur / 3)) : 0;
  const cf = rawCf > 0.05 ? Math.max(1 / srcFps, Math.round(rawCf * srcFps) / srcFps) : 0;
  const loopUnitDuration = cf > 0 ? srcDur - cf : srcDur;

  let resolvedCodec = codec;
  if (codec === 'auto') {
    const gpu = detectGPU();
    resolvedCodec = gpu.isGpu ? gpu.h264 : 'libx264';
  }
  if (isHardwareEncoder(resolvedCodec) && (info.video.width < GPU_MIN_DIMENSION || info.video.height < GPU_MIN_DIMENSION)) {
    resolvedCodec = 'libx264';
  }

  const outputDir = path.dirname(path.resolve(outputPath));
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffmpeg-render-pro-loop-'));
  const started = Date.now();

  try {
    let loopMaster = path.resolve(inputPath);

    // Step 1: Build the seamless loop master (only if crossfade > 0).
    // Take [cf, srcDur] as the main body and [0, cf] as the head, then xfade
    // the tail of the body into the head so the end blends seamlessly into the start.
    if (cf > 0.05) {
      loopMaster = path.join(workDir, 'loop-master.mp4');
      const io = getEncoderIO(resolvedCodec, { crf, cq, preset: encoderPreset });
      const offset = Math.max(0.05, srcDur - 2 * cf);

      const vChain = [
        `[0:v]split=2[vh][vb]`,
        `[vb]trim=start=${cf.toFixed(6)}:end=${srcDur.toFixed(6)},setpts=PTS-STARTPTS[vbody]`,
        `[vh]trim=start=0:end=${cf.toFixed(6)},setpts=PTS-STARTPTS[vhead]`,
        `[vbody][vhead]xfade=transition=${transition}:duration=${cf.toFixed(6)}:offset=${offset.toFixed(6)}${io.filter ? `,${io.filter}` : ''}[vout]`,
      ];

      const filterComplex = [...vChain];
      if (hasAudio) {
        filterComplex.push(
          `[0:a]asplit=2[ah][ab]`,
          `[ab]atrim=start=${cf.toFixed(6)}:end=${srcDur.toFixed(6)},asetpts=PTS-STARTPTS[abody]`,
          `[ah]atrim=start=0:end=${cf.toFixed(6)},asetpts=PTS-STARTPTS[ahead]`,
          `[abody][ahead]acrossfade=d=${cf.toFixed(6)}:c1=tri:c2=tri,apad,atrim=0:${loopUnitDuration.toFixed(6)},asetpts=PTS-STARTPTS[aout]`,
        );
      }

      const masterArgs = [
        '-nostdin', '-y',
        ...io.inputArgs,
        '-i', inputPath,
        '-filter_complex', filterComplex.join(';'),
        '-map', '[vout]',
        ...(hasAudio ? ['-map', '[aout]'] : ['-an']),
        '-r', String(Math.round(srcFps * 1000) / 1000),
        '-fps_mode', 'cfr',
        ...io.outputArgs,
        '-pix_fmt', 'yuv420p',
        ...(colorTags ? BT709_COLOR_ARGS : []),
        ...(hasAudio ? ['-c:a', 'aac', '-b:a', `${audioBitrate}k`] : []),
        loopMaster,
      ];
      await runFfmpeg(masterArgs, { signal });
    }

    // Step 2: Instant stream-copy concat to reach targetDuration.
    const loopCount = Math.max(1, Math.ceil(targetDuration / loopUnitDuration));
    const listPath = path.join(workDir, `loop-${crypto.randomBytes(4).toString('hex')}.txt`);
    const normMaster = toForwardSlashes(loopMaster).replace(/'/g, "'\\''");
    const lines = Array.from({ length: loopCount }, () => `file '${normMaster}'`);
    fs.writeFileSync(listPath, lines.join('\n') + '\n');

    const concatArgs = [
      '-nostdin', '-y',
      '-f', 'concat', '-safe', '0', '-i', listPath,
      '-t', targetDuration.toFixed(3),
      '-c', 'copy',
      '-movflags', '+faststart',
      outputPath,
    ];
    await runFfmpeg(concatArgs, { signal });

    const outInfo = await probeMedia(outputPath).catch(() => null);
    return {
      outputPath: path.resolve(outputPath),
      elapsed: (Date.now() - started) / 1000,
      targetDuration,
      actualDuration: outInfo?.duration || targetDuration,
      loopCount,
      loopUnitDuration,
      crossfade: cf,
      codec: cf > 0.05 ? resolvedCodec : 'copy',
    };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  }
}

module.exports = { buildLoop };
