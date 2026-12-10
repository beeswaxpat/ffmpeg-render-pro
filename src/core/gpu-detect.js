/**
 * GPU Detection - Cross-platform encoder discovery
 *
 * Probes ffmpeg for available hardware encoders, validates each with a
 * 1-frame test encode using the encoder's real production args, measures safe
 * concurrent GPU session capacity, and returns the best available option.
 *
 * Priority: h264_nvenc > h264_videotoolbox > h264_amf > h264_vaapi > h264_qsv > libx264
 *
 * Force modes:
 *   forceEncoder: 'cpu'  - skip GPU probing, always use libx264
 *   forceEncoder: 'gpu'  - fail if no GPU encoder found
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { ffmpegBin } = require('./ffmpeg-bin');

const ENCODER_PRIORITY = [
  { name: 'h264_nvenc',         label: 'NVIDIA NVENC',           platform: ['win32', 'linux'] },
  { name: 'h264_videotoolbox',  label: 'Apple VideoToolbox',     platform: ['darwin'] },
  { name: 'h264_amf',           label: 'AMD AMF',                platform: ['win32'] },
  { name: 'h264_vaapi',         label: 'VA-API (Linux)',         platform: ['linux'] },
  { name: 'h264_qsv',           label: 'Intel QSV',              platform: ['win32', 'linux'] },
];

const HEVC_ENCODERS = [
  { name: 'hevc_nvenc',         label: 'NVIDIA NVENC (HEVC)',    platform: ['win32', 'linux'] },
  { name: 'hevc_videotoolbox',  label: 'Apple VideoToolbox (HEVC)', platform: ['darwin'] },
  { name: 'hevc_amf',           label: 'AMD AMF (HEVC)',         platform: ['win32'] },
  { name: 'hevc_vaapi',         label: 'VA-API HEVC (Linux)',    platform: ['linux'] },
  { name: 'hevc_qsv',           label: 'Intel QSV (HEVC)',       platform: ['win32', 'linux'] },
];

// Explicit BT.709 limited-range tags prevent YouTube and browsers from
// shifting gamma or colors on dark space/ambient scenes.
const BT709_COLOR_ARGS = [
  '-colorspace', 'bt709',
  '-color_primaries', 'bt709',
  '-color_trc', 'bt709',
  '-color_range', 'tv',
];

// Hardware encoders enforce minimum frame dimensions (e.g. H.264 NVENC rejects
// frames narrower than 145px on Turing cards with a zero-byte output).
const GPU_MIN_DIMENSION = 160;

/**
 * Encoder candidates for a platform, in priority order.
 * @param {string} platform - Node platform string ('win32', 'linux', 'darwin')
 * @returns {{ h264: object[], hevc: object[] }}
 */
function getEncoderCandidates(platform) {
  return {
    h264: ENCODER_PRIORITY.filter(e => e.platform.includes(platform)),
    hevc: HEVC_ENCODERS.filter(e => e.platform.includes(platform)),
  };
}

/**
 * Return true if the encoder name is a known hardware encoder.
 */
function isHardwareEncoder(encoderName) {
  return typeof encoderName === 'string' && /_(nvenc|videotoolbox|amf|vaapi|qsv)$/.test(encoderName);
}

// Cache paths are resolved at call time, not module load, so tests (and
// multi-user setups) can redirect them via FFMPEG_RENDER_PRO_CACHE_DIR after
// the module is already required.
function getCacheDir() {
  return process.env.FFMPEG_RENDER_PRO_CACHE_DIR || path.join(os.homedir(), '.ffmpeg-render-pro');
}
function getCacheFile() {
  return path.join(getCacheDir(), 'gpu-cache.json');
}
const CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
// Bump when detection logic changes so upgraded installs re-probe instead of
// trusting up to 7 days of results from the old logic.
// v2: 256x256 probe frame (clears NVENC 145px minimum).
// v3: probes validate with real production args from getCodecArgs.
// v4: NVENC uses explicit VBR+CQ+spatial-aq args and probes concurrent maxSessions.
const CACHE_SCHEMA_VERSION = 4;

// Maximum supported resolution (8K)
const MAX_WIDTH = 7680;
const MAX_HEIGHT = 4320;

// Key process-lifetime caches by resolved ffmpeg binary path so changing
// FFMPEG_RENDER_PRO_FFMPEG mid-process (e.g. MCP server) takes effect cleanly.
let _ffmpegCheckBin = null;
let _ffmpegCheckCache = null;

function ffmpegMissingError(bin) {
  return bin === 'ffmpeg'
    ? 'ffmpeg not found on PATH. Install ffmpeg (https://ffmpeg.org/download.html) or set FFMPEG_RENDER_PRO_FFMPEG to its full path.'
    : `ffmpeg not found at FFMPEG_RENDER_PRO_FFMPEG=${bin}. Fix the path, or unset the variable to use ffmpeg from PATH.`;
}

function checkFFmpeg() {
  const bin = ffmpegBin();
  if (_ffmpegCheckCache !== null && _ffmpegCheckBin === bin) return _ffmpegCheckCache;
  try {
    const result = spawnSync(bin, ['-version'], {
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (result.error) {
      return { available: false, version: null, path: null, error: ffmpegMissingError(bin) };
    }
    const versionMatch = (result.stdout || '').match(/ffmpeg version (\S+)/);
    const version = versionMatch ? versionMatch[1] : 'unknown';
    _ffmpegCheckBin = bin;
    _ffmpegCheckCache = { available: true, version, path: bin, error: null };
    return _ffmpegCheckCache;
  } catch {
    return { available: false, version: null, path: null, error: ffmpegMissingError(bin) };
  }
}

/**
 * Get ffmpeg version string for cache invalidation.
 */
function getFFmpegVersion() {
  const check = checkFFmpeg();
  return check.version || 'unknown';
}

// Cache `ffmpeg -encoders` output keyed on resolved binary path.
let _encodersListBin = null;
let _encodersListCache = null;
function getEncodersList() {
  const bin = ffmpegBin();
  if (_encodersListCache !== null && _encodersListBin === bin) return _encodersListCache;
  try {
    const result = spawnSync(bin, ['-encoders'], {
      encoding: 'utf-8', timeout: 10000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    _encodersListBin = bin;
    _encodersListCache = result.stdout || '';
  } catch {
    _encodersListBin = bin;
    _encodersListCache = '';
  }
  return _encodersListCache;
}

/**
 * Check if an encoder is listed in ffmpeg -encoders output.
 */
function isEncoderListed(encoderName) {
  return getEncodersList().includes(encoderName);
}

/**
 * Validate an encoder by running a 1-frame test encode with production args.
 */
function validateEncoder(encoderName) {
  try {
    const result = spawnSync(ffmpegBin(), [
      '-f', 'lavfi', '-i', 'nullsrc=s=256x256:d=0.04',
      ...getCodecArgs(encoderName),
      '-f', 'null', os.platform() === 'win32' ? 'NUL' : '/dev/null',
    ], { encoding: 'utf-8', timeout: 10000, stdio: ['pipe', 'pipe', 'pipe'] });
    return result.status === 0;
  } catch {
    return false;
  }
}

/**
 * Probe how many concurrent sessions a hardware encoder can sustain (up to 8).
 * Tests descending [8, 4, 2, 1] using parallel 256x256 short encodes so modern
 * GPUs (e.g. GeForce drivers with an 8-session cap) pass on the first check in
 * under a second, while older 2-3 session GPUs drop to their safe limit.
 *
 * @param {string} encoderName
 * @param {number[]} [tiers=[8, 4, 2, 1]]
 * @returns {number}
 */
function probeMaxSessions(encoderName, tiers = [8, 4, 2, 1]) {
  if (!isHardwareEncoder(encoderName)) return 0;
  const bin = ffmpegBin();
  const codecArgs = getCodecArgs(encoderName);
  const nullTarget = os.platform() === 'win32' ? 'NUL' : '/dev/null';
  const script = `
    const { spawn } = require('child_process');
    const [bin, nullTarget, tiersJson, argsJson] = process.argv.slice(1);
    const tiers = JSON.parse(tiersJson);
    const codecArgs = JSON.parse(argsJson);
    const runN = (n) => Promise.all(Array.from({ length: n }, () => new Promise((res) => {
      const p = spawn(bin, ['-v', 'error', '-f', 'lavfi', '-i', 'nullsrc=s=256x256:d=0.25:r=30', ...codecArgs, '-f', 'null', nullTarget], { stdio: 'ignore' });
      const timer = setTimeout(() => { try { p.kill(); } catch {} res(false); }, 8000);
      p.on('error', () => { clearTimeout(timer); res(false); });
      p.on('close', (code) => { clearTimeout(timer); res(code === 0); });
    }))).then((results) => results.every(Boolean));
    (async () => {
      for (const n of tiers) {
        if (await runN(n)) { process.stdout.write(String(n)); return; }
      }
      process.stdout.write('1');
    })();
  `;
  try {
    const r = spawnSync(process.execPath, [
      '-e', script, bin, nullTarget, JSON.stringify(tiers), JSON.stringify(codecArgs),
    ], { encoding: 'utf-8', timeout: 25000, stdio: ['ignore', 'pipe', 'pipe'] });
    const n = parseInt((r.stdout || '').trim(), 10);
    return Number.isInteger(n) && n >= 1 ? n : 1;
  } catch {
    return 1;
  }
}

/**
 * Load cached GPU detection result.
 */
function loadCache() {
  try {
    const cacheFile = getCacheFile();
    if (!fs.existsSync(cacheFile)) return null;
    const data = JSON.parse(fs.readFileSync(cacheFile, 'utf-8'));
    if (data.cacheSchemaVersion !== CACHE_SCHEMA_VERSION) return null;
    const age = Date.now() - (data.timestamp || 0);
    if (age > CACHE_MAX_AGE_MS) return null;
    if (data.ffmpegVersion !== getFFmpegVersion()) return null;
    return data;
  } catch {
    return null;
  }
}

/**
 * Save GPU detection result to cache.
 */
function saveCache(result) {
  try {
    const cacheDir = getCacheDir();
    if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(getCacheFile(), JSON.stringify({
      ...result,
      timestamp: Date.now(),
      ffmpegVersion: getFFmpegVersion(),
      cacheSchemaVersion: CACHE_SCHEMA_VERSION,
    }, null, 2));
  } catch {}
}

/**
 * Detect the best available GPU encoder and its concurrent session capacity.
 *
 * @param {Object} [options]
 * @param {boolean} [options.force=false] - Ignore cache, re-probe
 * @param {boolean} [options.verbose=false] - Log probe details
 * @param {string} [options.forceEncoder] - 'cpu' to skip GPU, 'gpu' to require GPU
 * @returns {{ h264: string, hevc: string|null, label: string, isGpu: boolean, maxSessions: number, all: object[] }}
 */
function detectGPU(options = {}) {
  const { force = false, verbose = false, forceEncoder } = options;

  if (force) {
    _encodersListCache = null;
    _encodersListBin = null;
  }

  // Force CPU mode - skip all probing
  if (forceEncoder === 'cpu') {
    if (verbose) console.log('  GPU detection: forced CPU mode (--cpu)');
    return {
      h264: 'libx264',
      hevc: null,
      label: 'CPU (libx264) [forced]',
      isGpu: false,
      maxSessions: 0,
      all: [{ name: 'libx264', label: 'CPU (libx264)', codec: 'h264' }],
    };
  }

  // Check cache first (unless forcing)
  if (!force && forceEncoder !== 'gpu') {
    const cached = loadCache();
    if (cached && cached.result) {
      if (verbose) console.log('  GPU detection: using cached result');
      return {
        maxSessions: cached.result.isGpu ? 1 : 0,
        ...cached.result,
      };
    }
  }

  if (verbose) console.log('  GPU detection: probing available encoders...');

  const { h264: candidates, hevc: hevcCandidates } = getEncoderCandidates(os.platform());
  const available = [];

  // Test H.264 encoders
  let bestH264 = 'libx264';
  let bestLabel = 'CPU (libx264)';
  let isGpu = false;

  for (const encoder of candidates) {
    if (verbose) console.log(`  Testing ${encoder.name} (${encoder.label})...`);
    if (isEncoderListed(encoder.name) && validateEncoder(encoder.name)) {
      bestH264 = encoder.name;
      bestLabel = encoder.label;
      isGpu = true;
      available.push({ name: encoder.name, label: encoder.label, codec: 'h264' });
      if (verbose) console.log(`    \u2713 ${encoder.label} available and validated`);
      break;
    } else {
      if (verbose) console.log(`    \u2717 not available`);
    }
  }

  // Force GPU mode - fail if none found
  if (forceEncoder === 'gpu' && !isGpu) {
    throw new Error(
      'GPU encoding forced (--gpu) but no hardware encoder found.\n' +
      '  Tested: ' + candidates.map(c => c.label).join(', ') + '\n' +
      '  Install GPU drivers or remove --gpu to fall back to CPU.'
    );
  }

  // Probe concurrent session limit when a GPU encoder is available
  let maxSessions = 0;
  if (isGpu) {
    maxSessions = probeMaxSessions(bestH264);
    if (verbose) console.log(`    \u2713 Concurrent GPU sessions: ${maxSessions}`);
  }

  // Test HEVC encoders
  let bestHevc = null;
  for (const encoder of hevcCandidates) {
    if (isEncoderListed(encoder.name) && validateEncoder(encoder.name)) {
      bestHevc = encoder.name;
      available.push({ name: encoder.name, label: encoder.label, codec: 'hevc' });
      if (verbose) console.log(`    \u2713 ${encoder.label} (HEVC) available`);
      break;
    }
  }

  // libx264 is always available as fallback
  available.push({ name: 'libx264', label: 'CPU (libx264)', codec: 'h264' });

  const result = {
    h264: bestH264,
    hevc: bestHevc,
    label: bestLabel,
    isGpu,
    maxSessions,
    all: available,
  };

  saveCache({ result });
  return result;
}

/**
 * Validate render dimensions are within safe bounds.
 */
function validateResolution(width, height) {
  if (width <= 0 || height <= 0 || isNaN(width) || isNaN(height)) {
    throw new Error(`Invalid resolution: ${width}x${height}. Width and height must be positive numbers.`);
  }
  if (width > MAX_WIDTH || height > MAX_HEIGHT) {
    throw new Error(`Resolution ${width}x${height} exceeds maximum (${MAX_WIDTH}x${MAX_HEIGHT}). Reduce dimensions.`);
  }
}

function vtQuality(cq) {
  return String(Math.max(1, Math.min(100, Math.round(100 - cq * 2))));
}

/**
 * Get the full ffmpeg invocation recipe for an encoder, split by role:
 *   inputArgs  - hardware device init global options
 *   filter     - required -vf upload chain (e.g. VA-API), or null
 *   outputArgs - '-c:v ...' output options
 *
 * @param {string} encoder
 * @param {Object} [options]
 * @param {number} [options.crf=20]
 * @param {number} [options.cq=20]
 * @param {string} [options.preset]
 * @param {number} [options.threads] - Optional software encoder thread cap
 * @returns {{ inputArgs: string[], filter: string|null, outputArgs: string[] }}
 */
function getEncoderIO(encoder, options = {}) {
  const { crf = 20, cq = 20, preset, threads } = options;
  const threadArgs = Number.isInteger(threads) && threads > 0 ? ['-threads', String(threads)] : [];
  const soft = (outputArgs) => ({ inputArgs: [], filter: null, outputArgs });
  const vaapi = (outputArgs) => ({
    inputArgs: ['-init_hw_device', 'vaapi=va', '-filter_hw_device', 'va'],
    filter: 'format=nv12,hwupload',
    outputArgs,
  });

  switch (encoder) {
    case 'libx264':
      return soft(['-c:v', 'libx264', '-preset', preset || 'fast', '-crf', String(crf), ...threadArgs]);
    case 'libx265':
      return soft(['-c:v', 'libx265', '-preset', preset || 'fast', '-crf', String(crf), '-tag:v', 'hvc1', ...threadArgs]);
    case 'h264_nvenc':
      return soft(['-c:v', 'h264_nvenc', '-preset', preset || 'p4', '-rc', 'vbr', '-cq', String(cq), '-b:v', '0', '-spatial-aq', '1']);
    case 'hevc_nvenc':
      return soft(['-c:v', 'hevc_nvenc', '-preset', preset || 'p4', '-rc', 'vbr', '-cq', String(cq), '-b:v', '0', '-spatial-aq', '1', '-tag:v', 'hvc1']);
    case 'h264_videotoolbox':
      return soft(['-c:v', 'h264_videotoolbox', '-q:v', vtQuality(cq)]);
    case 'h264_amf':
      return soft(['-c:v', 'h264_amf', '-quality', 'balanced', '-rc', 'cqp', '-qp_i', String(cq), '-qp_p', String(cq)]);
    case 'h264_vaapi':
      return vaapi(['-c:v', 'h264_vaapi', '-qp', String(cq)]);
    case 'h264_qsv':
      return soft(['-c:v', 'h264_qsv', '-global_quality', String(cq)]);
    case 'hevc_videotoolbox':
      return soft(['-c:v', 'hevc_videotoolbox', '-q:v', vtQuality(cq), '-tag:v', 'hvc1']);
    case 'hevc_amf':
      return soft(['-c:v', 'hevc_amf', '-quality', 'balanced', '-rc', 'cqp', '-qp_i', String(cq), '-qp_p', String(cq), '-tag:v', 'hvc1']);
    case 'hevc_vaapi':
      return vaapi(['-c:v', 'hevc_vaapi', '-qp', String(cq), '-tag:v', 'hvc1']);
    case 'hevc_qsv':
      return soft(['-c:v', 'hevc_qsv', '-global_quality', String(cq), '-tag:v', 'hvc1']);
    default:
      return soft(['-c:v', encoder, '-preset', preset || 'fast', '-crf', String(crf), ...threadArgs]);
  }
}

/**
 * Get codec args for the given encoder as a flat array.
 */
function getCodecArgs(encoder, options = {}) {
  const io = getEncoderIO(encoder, options);
  return [
    ...io.inputArgs,
    ...(io.filter ? ['-vf', io.filter] : []),
    ...io.outputArgs,
  ];
}

module.exports = {
  detectGPU,
  getCodecArgs,
  getEncoderIO,
  getEncoderCandidates,
  validateEncoder,
  probeMaxSessions,
  isHardwareEncoder,
  getFFmpegVersion,
  checkFFmpeg,
  validateResolution,
  BT709_COLOR_ARGS,
  GPU_MIN_DIMENSION,
  CACHE_SCHEMA_VERSION,
  MAX_WIDTH,
  MAX_HEIGHT,
};
