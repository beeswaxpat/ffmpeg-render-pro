/**
 * Multi-Layer Audio Mixer - 3-layer ambient soundscape & soundtrack builder
 *
 * Combines bed layers (main + background atmosphere) and sparse timed accents
 * with amix normalize=0 (no auto-level crushing), alimiter=limit=0.95 (no
 * clipping), and YouTube loudness targets (-14 LUFS Shorts / -22 LUFS ambient).
 * Optionally muxes the finished soundtrack straight onto a video (video copy).
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { ffmpegBin } = require('./ffmpeg-bin');
const { checkFFmpeg } = require('./gpu-detect');
const { resolveLoudness } = require('./audio-merge');
const { probeMedia } = require('./probe');

const STDERR_CAP = 8192;

/**
 * Pick an audio encoder and args from the output file extension.
 */
function audioCodecArgsForExt(outputPath, bitrate, sampleRate) {
  const ext = path.extname(outputPath).toLowerCase();
  const common = ['-ar', String(sampleRate), '-ac', '2'];
  switch (ext) {
    case '.wav':
      return [...common, '-c:a', 'pcm_s16le'];
    case '.mp3':
      return [...common, '-c:a', 'libmp3lame', '-b:a', `${bitrate}k`];
    case '.flac':
      return [...common, '-c:a', 'flac'];
    case '.ogg':
    case '.opus':
      return [...common, '-c:a', 'libopus', '-b:a', `${bitrate}k`];
    case '.mp4':
    case '.m4a':
    case '.aac':
    default:
      return [...common, '-c:a', 'aac', '-b:a', `${bitrate}k`];
  }
}

/**
 * Mix multiple audio layers and timed one-shot accents into one soundtrack
 * (or directly mux onto a video file without re-encoding video).
 *
 * @param {Object} options
 * @param {string} options.outputPath - Destination audio (.mp3/.wav/.m4a) or video (.mp4 when videoPath is set)
 * @param {string} [options.videoPath] - Optional video file to mux onto with -c:v copy
 * @param {number} [options.duration] - Target duration in seconds (auto-probed from videoPath when omitted)
 * @param {Array<{ path: string, volume?: number, loop?: boolean, fadeIn?: number, fadeOut?: number, filter?: string }>} options.layers - Continuous bed layers
 * @param {Array<{ path: string, at: number, volume?: number, fadeIn?: number, fadeOut?: number }>} [options.accents=[]] - Sparse one-shot accents at exact timestamps (seconds)
 * @param {boolean} [options.normalize=true] - Apply loudnorm
 * @param {string|number} [options.loudnessTarget='ambient'] - 'ambient' (-22), 'shorts' (-14), 'sleep' (-24), or numeric LUFS
 * @param {number} [options.limiter=0.95] - Peak limiter ceiling (0 to disable)
 * @param {number} [options.fadeIn=0] - Master fade-in in seconds
 * @param {number} [options.fadeOut=0] - Master fade-out in seconds
 * @param {number} [options.bitrate=320] - Audio bitrate in kbps
 * @param {number} [options.sampleRate=44100] - Output sample rate in Hz
 */
async function mixAudio(options) {
  const {
    outputPath,
    videoPath,
    duration: requestedDuration,
    layers = [],
    accents = [],
    normalize = true,
    loudnessTarget = 'ambient',
    limiter = 0.95,
    fadeIn = 0,
    fadeOut = 0,
    bitrate = 320,
    sampleRate = 44100,
  } = options;

  const ff = checkFFmpeg();
  if (!ff.available) throw new Error(ff.error);

  if (!outputPath || typeof outputPath !== 'string') {
    throw new Error('mixAudio: outputPath is required and must be a string.');
  }
  if (!Array.isArray(layers) || layers.length === 0) {
    throw new Error('mixAudio: at least one audio layer is required in layers[].');
  }
  if (videoPath && !fs.existsSync(videoPath)) {
    throw new Error(`mixAudio: videoPath not found: ${videoPath}`);
  }
  for (const l of layers) {
    if (!l || !l.path || !fs.existsSync(l.path)) {
      throw new Error(`mixAudio: layer file not found: ${l?.path}`);
    }
  }
  for (const a of accents) {
    if (!a || !a.path || !fs.existsSync(a.path)) {
      throw new Error(`mixAudio: accent file not found: ${a?.path}`);
    }
  }

  let totalDuration = requestedDuration;
  if (!totalDuration && videoPath) {
    const vInfo = await probeMedia(videoPath);
    totalDuration = vInfo.duration;
  }
  if (!totalDuration || !Number.isFinite(totalDuration) || totalDuration <= 0) {
    throw new Error('mixAudio: duration is required (or pass videoPath to match its length).');
  }

  const outputDir = path.dirname(path.resolve(outputPath));
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

  // Assemble inputs: optional video is input 0, then layers, then accents
  const args = ['-nostdin', '-y'];
  let inputIdx = 0;

  if (videoPath) {
    args.push('-i', videoPath);
    inputIdx++;
  }

  const filterChains = [];
  const mixInputs = [];

  for (let i = 0; i < layers.length; i++) {
    const l = layers[i];
    const shouldLoop = l.loop !== false;
    if (shouldLoop) args.push('-stream_loop', '-1');
    args.push('-i', l.path);

    const vol = l.volume !== undefined ? Number(l.volume) : 1.0;
    const ops = [
      `aformat=sample_rates=${sampleRate}:channel_layouts=stereo`,
      `atrim=0:${totalDuration.toFixed(3)}`,
      'asetpts=PTS-STARTPTS',
      `volume=${vol}`,
    ];
    if (l.filter) ops.push(l.filter);
    if (l.fadeIn > 0) ops.push(`afade=t=in:st=0:d=${l.fadeIn}`);
    if (l.fadeOut > 0 && totalDuration > l.fadeOut) {
      ops.push(`afade=t=out:st=${(totalDuration - l.fadeOut).toFixed(3)}:d=${l.fadeOut}`);
    }

    const label = `[l${i}]`;
    filterChains.push(`[${inputIdx}:a]${ops.join(',')}${label}`);
    mixInputs.push(label);
    inputIdx++;
  }

  for (let i = 0; i < accents.length; i++) {
    const a = accents[i];
    args.push('-i', a.path);

    const vol = a.volume !== undefined ? Number(a.volume) : 0.16;
    const atMs = Math.max(0, Math.round((Number(a.at) || 0) * 1000));
    const ops = [
      `aformat=sample_rates=${sampleRate}:channel_layouts=stereo`,
      `volume=${vol}`,
    ];
    if (a.fadeIn > 0) ops.push(`afade=t=in:st=0:d=${a.fadeIn}`);
    if (a.fadeOut > 0) {
      const aInfo = await probeMedia(a.path).catch(() => null);
      const aDur = aInfo?.duration || 0;
      if (aDur > a.fadeOut) {
        ops.push(`afade=t=out:st=${(aDur - a.fadeOut).toFixed(3)}:d=${a.fadeOut}`);
      }
    }
    if (atMs > 0) ops.push(`adelay=${atMs}|${atMs}`);

    const label = `[ac${i}]`;
    filterChains.push(`[${inputIdx}:a]${ops.join(',')}${label}`);
    mixInputs.push(label);
    inputIdx++;
  }

  // Mix with normalize=0 so layer volumes stay exact (no auto-crushing)
  const masterOps = [];
  if (mixInputs.length === 1) {
    filterChains.push(`${mixInputs[0]}anull[mixed]`);
  } else {
    filterChains.push(
      `${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=first:dropout_transition=0:normalize=0[mixed]`
    );
  }

  masterOps.push(`atrim=0:${totalDuration.toFixed(3)}`);
  if (fadeIn > 0) masterOps.push(`afade=t=in:st=0:d=${fadeIn}`);
  if (fadeOut > 0 && totalDuration > fadeOut) {
    masterOps.push(`afade=t=out:st=${(totalDuration - fadeOut).toFixed(3)}:d=${fadeOut}`);
  }
  if (limiter && limiter > 0 && limiter <= 1) {
    masterOps.push(`alimiter=limit=${limiter}`);
  }
  if (normalize) {
    const target = resolveLoudness(loudnessTarget);
    masterOps.push(`loudnorm=I=${target.I}:TP=${target.TP}:LRA=${target.LRA}`);
  }

  filterChains.push(`[mixed]${masterOps.join(',')}[aout]`);

  args.push('-filter_complex', filterChains.join(';'));

  if (videoPath) {
    args.push('-map', '0:v:0', '-map', '[aout]', '-c:v', 'copy');
    args.push(...audioCodecArgsForExt(outputPath, bitrate, sampleRate));
    args.push('-shortest', '-movflags', '+faststart');
  } else {
    args.push('-map', '[aout]');
    args.push(...audioCodecArgsForExt(outputPath, bitrate, sampleRate));
    if (path.extname(outputPath).toLowerCase() === '.m4a') {
      args.push('-movflags', '+faststart');
    }
  }

  args.push(outputPath);

  await new Promise((resolve, reject) => {
    const proc = spawn(ffmpegBin(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (c) => {
      stderr += c.toString();
      if (stderr.length > STDERR_CAP) stderr = stderr.slice(-STDERR_CAP);
    });
    proc.on('error', (err) => reject(new Error(`mixAudio spawn error: ${err.message}`)));
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`mixAudio failed (code ${code})\n${stderr.slice(-500)}`));
    });
  });

  return {
    outputPath: path.resolve(outputPath),
    duration: totalDuration,
    layersCount: layers.length,
    accentsCount: accents.length,
    bitrate,
    sampleRate,
    muxedVideo: Boolean(videoPath),
  };
}

module.exports = { mixAudio };
