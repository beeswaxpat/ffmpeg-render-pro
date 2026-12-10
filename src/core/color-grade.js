/**
 * Color Grade - Apply ffmpeg video filter chains and .cube LUTs
 *
 * Accepts named presets, custom -vf filter strings, and 1D/3D .cube LUT files.
 * Tags outputs BT.709 limited range by default so YouTube and browsers keep
 * dark scenes accurate.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const { getEncoderIO, isHardwareEncoder, BT709_COLOR_ARGS } = require('./gpu-detect');
const { ffmpegBin } = require('./ffmpeg-bin');
const { escapeFilterValue, toForwardSlashes } = require('./probe');

const STDERR_CAP = 8192;

const PRESETS = {
  'noir': [
    'eq=brightness=-0.015:contrast=1.07:saturation=0.92',
    'colorbalance=rs=-0.04:gs=0.01:bs=0.06:rm=-0.025:gm=0.005:bm=0.04',
    "curves=m='0/0 0.25/0.21 0.5/0.51 0.75/0.80 1/1'",
  ].join(','),
  'warm': [
    'eq=brightness=0.02:contrast=1.05:saturation=1.1',
    'colorbalance=rs=0.05:gs=0.02:bs=-0.03:rm=0.03:gm=0.01:bm=-0.02',
  ].join(','),
  'cool': [
    'eq=brightness=-0.01:contrast=1.04:saturation=0.95',
    'colorbalance=rs=-0.03:gs=0.0:bs=0.05:rm=-0.02:gm=0.0:bm=0.03',
  ].join(','),
  'cinematic': [
    'eq=brightness=-0.01:contrast=1.08:saturation=0.88',
    "curves=m='0/0 0.15/0.12 0.5/0.52 0.85/0.88 1/1'",
    'colorbalance=rs=-0.02:gs=0.01:bs=0.04',
  ].join(','),
  'vintage': [
    'eq=brightness=0.01:contrast=0.95:saturation=0.7',
    'colorbalance=rs=0.06:gs=0.02:bs=-0.04',
    "curves=m='0/0.03 0.25/0.22 0.5/0.50 0.75/0.78 1/0.95'",
  ].join(','),
  'lunar': [
    'eq=brightness=-0.01:contrast=1.10:saturation=0.90',
    'colorbalance=rs=-0.02:gs=0.0:bs=0.03:rh=-0.01:gh=0.0:bh=0.02',
    "curves=m='0/0 0.08/0.04 0.5/0.52 0.9/0.94 1/1'",
  ].join(','),
  'solar': [
    'eq=brightness=0.01:contrast=1.12:saturation=1.14',
    "curves=m='0/0 0.10/0.06 0.5/0.54 0.88/0.93 1/1'",
  ].join(','),
  'deep-space': [
    'eq=brightness=-0.02:contrast=1.14:saturation=1.05',
    'colorbalance=rs=-0.03:gs=-0.01:bs=0.04',
    "curves=m='0/0 0.06/0.02 0.5/0.50 0.9/0.95 1/1'",
  ].join(','),
};

/**
 * Inspect a .cube LUT header to pick lut1d vs lut3d automatically.
 */
function detectLutFilter(lutPath, lutType) {
  if (lutType === '1d') return 'lut1d';
  if (lutType === '3d') return 'lut3d';
  try {
    const head = fs.readFileSync(lutPath, 'utf-8').slice(0, 2048);
    if (/^\s*LUT_1D_SIZE\b/m.test(head)) return 'lut1d';
  } catch {}
  return 'lut3d';
}

/**
 * Build an ffmpeg LUT filter expression for a .cube file.
 */
function buildLutFilter(lutPath, lutType) {
  const fn = detectLutFilter(lutPath, lutType);
  const escaped = escapeFilterValue(toForwardSlashes(lutPath));
  return fn === 'lut1d'
    ? `lut1d=file=${escaped}:interp=linear`
    : `lut3d=file=${escaped}`;
}

/**
 * Build the ffmpeg argv for a color grade. Exported for tests.
 */
function buildColorGradeArgs({
  inputPath,
  outputPath,
  filterChain,
  lutPath,
  lutType,
  codec,
  crf,
  cq,
  encoderPreset,
  keepAudio,
  colorTags = true,
}) {
  const io = getEncoderIO(codec, { crf, cq, preset: encoderPreset });
  const parts = [];
  if (lutPath) parts.push(buildLutFilter(lutPath, lutType));
  if (filterChain) parts.push(filterChain);
  if (io.filter) parts.push(io.filter);
  const vf = parts.join(',');

  return [
    '-y',
    ...io.inputArgs,
    '-i', inputPath,
    '-vf', vf,
    ...io.outputArgs,
    '-pix_fmt', 'yuv420p',
    ...(colorTags ? BT709_COLOR_ARGS : []),
    '-movflags', '+faststart',
    ...(keepAudio ? ['-map', '0:v:0', '-map', '0:a?', '-c:a', 'copy'] : ['-an']),
    outputPath,
  ];
}

/**
 * Apply a color grade, .cube LUT, or custom video filter to a video file.
 *
 * @param {Object} options
 * @param {string} options.inputPath - Input video file
 * @param {string} options.outputPath - Output file path
 * @param {string} [options.filter] - Custom ffmpeg -vf filter string
 * @param {string} [options.preset] - Built-in preset name
 * @param {string} [options.lutPath] - Optional path to a .cube LUT (1D or 3D)
 * @param {'1d'|'3d'} [options.lutType] - Force lut1d or lut3d (auto-detected from .cube header)
 * @param {string} [options.codec='libx264'] - Encoder for output
 * @param {number} [options.crf=18] - CRF quality
 * @param {number} [options.cq=18] - CQ quality for GPU encoders
 * @param {string} [options.encoderPreset='medium'] - Encoder speed preset
 * @param {boolean} [options.keepAudio=false] - Stream-copy the input audio track
 * @param {boolean} [options.colorTags=true] - Tag output stream BT.709 limited range
 * @returns {Promise<void>}
 */
function colorGrade(options) {
  const {
    inputPath, outputPath,
    filter,
    preset,
    lutPath,
    lutType,
    codec = 'libx264',
    crf = 18,
    cq = 18,
    encoderPreset,
    keepAudio = false,
    colorTags = true,
  } = options;
  const effectivePreset = encoderPreset || (isHardwareEncoder(codec) ? undefined : 'medium');

  for (const [name, val] of [['inputPath', inputPath], ['outputPath', outputPath]]) {
    if (!val || typeof val !== 'string') {
      return Promise.reject(new Error(`colorGrade: ${name} is required and must be a string.`));
    }
  }

  if (lutPath && !fs.existsSync(lutPath)) {
    return Promise.reject(new Error(`colorGrade: LUT file not found: ${lutPath}`));
  }

  const filterChain = filter || PRESETS[preset] || null;
  if (!filterChain && !lutPath) {
    return Promise.reject(new Error(
      `No filter provided. Use 'filter' for custom, 'lutPath' for a .cube LUT, or 'preset' from: ${Object.keys(PRESETS).join(', ')}`
    ));
  }

  return new Promise((resolve, reject) => {
    const args = buildColorGradeArgs({
      inputPath, outputPath, filterChain, lutPath, lutType,
      codec, crf, cq, encoderPreset: effectivePreset, keepAudio, colorTags,
    });

    const ffmpeg = spawn(ffmpegBin(), args, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stderrData = '';
    ffmpeg.stderr.on('data', (chunk) => {
      stderrData += chunk.toString();
      if (stderrData.length > STDERR_CAP) stderrData = stderrData.slice(-STDERR_CAP);
    });

    ffmpeg.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Color grade failed (code ${code})\n${stderrData.slice(-500)}`));
      }
    });

    ffmpeg.on('error', (err) => {
      reject(new Error(`Color grade error: ${err.message}`));
    });
  });
}

module.exports = { colorGrade, PRESETS, buildColorGradeArgs, buildLutFilter, detectLutFilter };
