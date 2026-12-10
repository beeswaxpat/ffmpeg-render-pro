/**
 * Sequence Renderer - Turn an image sequence into an H.264/HEVC MP4
 *
 * Uses ffmpeg's ffconcat demuxer so arbitrarily named/dated frames work cleanly
 * without fragile %04d numbering, supports optional per-frame text labels via
 * file_packet_meta + drawtext, .cube LUTs, BT.709 color tagging, and optional
 * target-filesize CRF search (for web embeds and strict upload limits).
 */
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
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
const { PRESETS: COLOR_PRESETS, buildLutFilter } = require('./color-grade');
const { buildScaleFilter } = require('./video-processor');
const { isFaststart, toForwardSlashes, escapeFilterValue, ffconcatQuote } = require('./probe');

const STDERR_CAP = 8192;
const DEFAULT_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff']);

/**
 * Natural sort comparator so frame_2.png sorts before frame_10.png.
 */
const naturalCompare = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;

/**
 * Check whether the active ffmpeg binary includes the drawtext filter (libfreetype).
 */
let _drawtextBin = null;
let _drawtextAvailable = null;
function hasDrawtextFilter() {
  const bin = ffmpegBin();
  if (_drawtextAvailable !== null && _drawtextBin === bin) return _drawtextAvailable;
  try {
    const r = spawnSync(bin, ['-hide_banner', '-filters'], { encoding: 'utf-8', timeout: 8000 });
    _drawtextBin = bin;
    _drawtextAvailable = /\bdrawtext\b/.test(r.stdout || '');
  } catch {
    _drawtextBin = bin;
    _drawtextAvailable = false;
  }
  return _drawtextAvailable;
}

/**
 * Discover a usable system TTF/OTF font for drawtext when caller omits fontFile.
 */
function findDefaultFont() {
  const candidates = process.platform === 'win32'
    ? [
        'C:/Windows/Fonts/segoeui.ttf',
        'C:/Windows/Fonts/arial.ttf',
        'C:/Windows/Fonts/consola.ttf',
      ]
    : process.platform === 'darwin'
      ? [
          '/System/Library/Fonts/Helvetica.ttc',
          '/System/Library/Fonts/SFNS.ttf',
          '/Library/Fonts/Arial.ttf',
        ]
      : [
          '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
          '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
          '/usr/share/fonts/TTF/DejaVuSans.ttf',
        ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

/**
 * Build ffconcat manifest text with optional per-frame metadata labels.
 */
function buildSequenceManifest(files, labels) {
  const lines = ['ffconcat version 1.0'];
  for (let i = 0; i < files.length; i++) {
    lines.push(`file ${ffconcatQuote(toForwardSlashes(path.resolve(files[i])))}`);
    if (labels && labels[i] !== undefined && labels[i] !== null) {
      lines.push(`file_packet_meta frp_label ${ffconcatQuote(String(labels[i]))}`);
    }
  }
  return lines.join('\n') + '\n';
}

/**
 * Log-slope CRF search helper (hits a target byte range in 2-4 encodes).
 */
function nextCrfForSize(tries, { min, max, lo = 14, hi = 38 }) {
  const last = tries[tries.length - 1];
  if (last.bytes >= min && last.bytes <= max) return null;
  const target = Math.log2((min + max) / 2);
  const y = (t) => Math.log2(Math.max(1, t.bytes));
  const big = tries.filter((t) => t.bytes > max).sort((a, b) => b.crf - a.crf)[0];
  const small = tries.filter((t) => t.bytes < min).sort((a, b) => a.crf - b.crf)[0];
  const bracket = big && small && small.crf > big.crf;
  let guess;
  if (bracket) {
    guess = big.crf + ((y(big) - target) * (small.crf - big.crf)) / (y(big) - y(small));
  } else {
    const prev = tries[tries.length - 2];
    const slope = prev && prev.crf !== last.crf ? (y(last) - y(prev)) / (last.crf - prev.crf) : 0;
    guess = slope < -0.02 ? last.crf + (target - y(last)) / slope : last.crf + 6 * (y(last) - target);
  }
  const tried = new Set(tries.map((t) => t.crf));
  let next = Math.min(hi, Math.max(lo, Math.round(guess)));
  if (tried.has(next)) {
    const dir = last.bytes > max ? 1 : -1;
    next = last.crf + dir;
    while (tried.has(next)) next += dir;
  }
  if (next < lo || next > hi) return null;
  if (bracket && !(next > big.crf && next < small.crf)) return null;
  return next;
}

function spawnFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegBin(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (c) => {
      stderr += c.toString();
      if (stderr.length > STDERR_CAP) stderr = stderr.slice(-STDERR_CAP);
    });
    proc.on('error', (err) => reject(new Error(`renderSequence spawn error: ${err.message}`)));
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`renderSequence failed (code ${code})\n${stderr.slice(-500)}`));
    });
  });
}

/**
 * Render an image sequence (from a directory or explicit file list) to MP4.
 *
 * @param {Object} options
 * @param {string} [options.inputDir] - Directory containing image frames
 * @param {string[]} [options.files] - Explicit ordered list of image file paths
 * @param {string} options.outputPath - Output MP4 path
 * @param {number} [options.fps=30] - Output framerate
 * @param {number} [options.width] - Target width (even)
 * @param {number} [options.height] - Target height (even)
 * @param {'cover'|'contain'|'stretch'} [options.fit='contain'] - Resize fit mode
 * @param {string} [options.lutPath] - Optional .cube LUT file (1D or 3D)
 * @param {'1d'|'3d'} [options.lutType]
 * @param {string} [options.preset] - Optional color grade preset name
 * @param {string} [options.filter] - Optional custom -vf filter string
 * @param {string[]|Function} [options.labels] - Per-frame caption array or (file, index) => string
 * @param {string} [options.fontFile] - Path to TTF/OTF font for labels
 * @param {number} [options.labelSize=28]
 * @param {string} [options.labelColor='white@0.85']
 * @param {number} [options.labelMargin=24]
 * @param {'bottom-left'|'bottom-right'|'top-left'|'top-right'} [options.labelPosition='bottom-left']
 * @param {string} [options.codec='auto'] - 'auto' (GPU if available unless targetBytes is set), 'libx264', etc.
 * @param {number} [options.crf=20]
 * @param {number} [options.cq=20]
 * @param {string} [options.encoderPreset='medium']
 * @param {{ min: number, max: number, maxTries?: number }} [options.targetBytes] - Auto-tune CRF to fit a byte budget
 * @param {number} [options.keyframeInterval] - Optional fixed GOP interval
 * @param {boolean} [options.colorTags=true]
 */
async function renderSequence(options) {
  const {
    inputDir,
    files: explicitFiles,
    outputPath,
    fps = 30,
    width,
    height,
    fit = 'contain',
    lutPath,
    lutType,
    preset,
    filter,
    labels: rawLabels,
    fontFile,
    labelSize = 28,
    labelColor = 'white@0.85',
    labelMargin = 24,
    labelPosition = 'bottom-left',
    codec = 'auto',
    crf = 20,
    cq = 20,
    encoderPreset,
    targetBytes,
    keyframeInterval,
    colorTags = true,
  } = options;

  const ff = checkFFmpeg();
  if (!ff.available) throw new Error(ff.error);

  if (!outputPath || typeof outputPath !== 'string') {
    throw new Error('renderSequence: outputPath is required and must be a string.');
  }

  let files = [];
  if (Array.isArray(explicitFiles) && explicitFiles.length > 0) {
    files = explicitFiles.map((f) => path.resolve(f));
  } else if (inputDir && typeof inputDir === 'string') {
    if (!fs.existsSync(inputDir)) throw new Error(`renderSequence: inputDir not found: ${inputDir}`);
    files = fs.readdirSync(inputDir)
      .filter((name) => DEFAULT_IMAGE_EXTS.has(path.extname(name).toLowerCase()))
      .sort(naturalCompare)
      .map((name) => path.join(path.resolve(inputDir), name));
  } else {
    throw new Error('renderSequence: provide either inputDir or a non-empty files array.');
  }

  if (files.length === 0) {
    throw new Error(`renderSequence: no image files found${inputDir ? ` in ${inputDir}` : ''}.`);
  }
  for (const f of files) {
    if (!fs.existsSync(f)) throw new Error(`renderSequence: image file not found: ${f}`);
  }
  if (lutPath && !fs.existsSync(lutPath)) {
    throw new Error(`renderSequence: LUT file not found: ${lutPath}`);
  }
  if (preset && !COLOR_PRESETS[preset]) {
    throw new Error(`renderSequence: unknown color preset "${preset}". Available: ${Object.keys(COLOR_PRESETS).join(', ')}`);
  }
  if (width && height) {
    validateResolution(width, height);
    if (width % 2 !== 0 || height % 2 !== 0) {
      throw new Error(`Resolution ${width}x${height} must be even for yuv420p encoding.`);
    }
  }

  // Resolve per-frame labels if provided
  let labels = null;
  if (typeof rawLabels === 'function') {
    labels = files.map((f, i) => rawLabels(f, i));
  } else if (Array.isArray(rawLabels) && rawLabels.length > 0) {
    labels = rawLabels;
  }

  let resolvedFont = fontFile || null;
  if (labels) {
    if (!hasDrawtextFilter()) {
      throw new Error('renderSequence: labels require ffmpeg compiled with the drawtext filter (libfreetype).');
    }
    resolvedFont = resolvedFont || findDefaultFont();
    if (!resolvedFont || !fs.existsSync(resolvedFont)) {
      throw new Error('renderSequence: labels require a valid fontFile (no system TTF font auto-detected).');
    }
  }

  // Target-filesize search uses libx264 for predictable CRF->size scaling
  let resolvedCodec = codec;
  if (codec === 'auto') {
    if (targetBytes) {
      resolvedCodec = 'libx264';
    } else {
      const gpu = detectGPU();
      resolvedCodec = gpu.isGpu ? gpu.h264 : 'libx264';
    }
  }
  if (isHardwareEncoder(resolvedCodec) && width && height && (width < GPU_MIN_DIMENSION || height < GPU_MIN_DIMENSION)) {
    resolvedCodec = 'libx264';
  }

  const outputDir = path.dirname(path.resolve(outputPath));
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffmpeg-render-pro-seq-'));
  const listPath = path.join(workDir, 'frames.ffconcat');
  fs.writeFileSync(listPath, buildSequenceManifest(files, labels));

  const buildArgs = (activeCrf, destPath) => {
    const effectivePreset = encoderPreset || (isHardwareEncoder(resolvedCodec) ? undefined : 'medium');
    const io = getEncoderIO(resolvedCodec, { crf: activeCrf, cq: activeCrf, preset: effectivePreset });
    const vfParts = [`setpts=N/(${fps}*TB)`];
    if (lutPath) vfParts.push(buildLutFilter(lutPath, lutType));
    if (width && height) {
      vfParts.push(buildScaleFilter(width, height, fit));
    } else {
      // Ensure even dimensions when source images have odd sizes
      vfParts.push('scale=trunc(iw/2)*2:trunc(ih/2)*2:flags=lanczos');
    }
    if (preset && COLOR_PRESETS[preset]) vfParts.push(COLOR_PRESETS[preset]);
    if (filter) vfParts.push(filter);
    vfParts.push('format=yuv420p');
    if (colorTags) {
      vfParts.push('setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709');
    }
    if (labels && resolvedFont) {
      const xExpr = labelPosition.endsWith('right') ? `w-${labelMargin}-tw` : String(labelMargin);
      const yExpr = labelPosition.startsWith('top') ? String(labelMargin) : `h-${labelMargin}-lh`;
      vfParts.push('drawtext=' + [
        `fontfile=${escapeFilterValue(toForwardSlashes(resolvedFont))}`,
        "text='%{metadata\\:frp_label}'",
        `fontsize=${labelSize}`,
        `fontcolor=${labelColor}`,
        `x=${xExpr}`,
        `y=${yExpr}`,
      ].join(':'));
    }
    if (io.filter) vfParts.push(io.filter);

    const gopArgs = Number.isInteger(keyframeInterval) && keyframeInterval > 0
      ? ['-g', String(keyframeInterval), '-keyint_min', String(keyframeInterval), '-sc_threshold', '0']
      : [];

    return [
      '-nostdin', '-y',
      ...io.inputArgs,
      '-f', 'concat', '-safe', '0', '-i', toForwardSlashes(listPath),
      '-vf', vfParts.join(','),
      '-r', String(fps), '-fps_mode', 'cfr',
      ...io.outputArgs,
      '-pix_fmt', 'yuv420p',
      ...gopArgs,
      ...(colorTags ? BT709_COLOR_ARGS : []),
      '-an',
      '-movflags', '+faststart',
      destPath,
    ];
  };

  const started = Date.now();
  try {
    let finalCrf = isHardwareEncoder(resolvedCodec) ? cq : crf;
    let tries = [];

    if (targetBytes && Number(targetBytes.max) > 0) {
      const min = Math.max(0, Number(targetBytes.min) || 0);
      const max = Number(targetBytes.max);
      const maxTries = Math.max(1, Number(targetBytes.maxTries) || 5);
      let curCrf = crf;

      for (let i = 0; i < maxTries; i++) {
        const candidatePath = path.join(workDir, `try-crf-${curCrf}.mp4`);
        await spawnFfmpeg(buildArgs(curCrf, candidatePath));
        const bytes = fs.statSync(candidatePath).size;
        tries.push({ crf: curCrf, bytes, path: candidatePath });
        const next = nextCrfForSize(tries, { min, max });
        if (next === null) break;
        curCrf = next;
      }

      const inRange = tries.filter((t) => t.bytes >= min && t.bytes <= max);
      const under = tries.filter((t) => t.bytes <= max).sort((a, b) => b.bytes - a.bytes);
      const pick = inRange[0] || under[0] || tries.sort((a, b) => a.bytes - b.bytes)[0];
      fs.copyFileSync(pick.path, outputPath);
      finalCrf = pick.crf;
    } else {
      await spawnFfmpeg(buildArgs(finalCrf, outputPath));
    }

    const bytes = fs.statSync(outputPath).size;
    return {
      outputPath: path.resolve(outputPath),
      frames: files.length,
      fps,
      duration: files.length / fps,
      bytes,
      crf: finalCrf,
      codec: resolvedCodec,
      elapsed: (Date.now() - started) / 1000,
      faststart: isFaststart(outputPath),
    };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  }
}

module.exports = { renderSequence, buildSequenceManifest, nextCrfForSize, findDefaultFont, hasDrawtextFilter };
