/**
 * Media Probe & Filter Helpers - Shared ffprobe metadata reader and utilities
 *
 * Provides async and sync media inspection, a zero-spawn MP4 faststart check,
 * and safe filtergraph value escaping for Windows and POSIX paths.
 */
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const { ffprobeBin } = require('./ffmpeg-bin');

const STDERR_CAP = 8192;

/**
 * Terminate a child process and any child processes it spawned (important on
 * Windows when ffmpeg on PATH is a wrapper shim such as Chocolatey/Scoop).
 */
function killProcessTree(proc) {
  if (!proc || proc.killed) return;
  if (process.platform === 'win32' && proc.pid) {
    try {
      spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', timeout: 3000 });
      return;
    } catch {}
  }
  try { proc.kill(); } catch {}
}

/**
 * Parse an ffprobe rational string like "30000/1001" or "60/1" into a number.
 * Returns null if unparseable or zero denominator.
 */
function parseFraction(str) {
  if (typeof str === 'number') return Number.isFinite(str) ? str : null;
  if (typeof str !== 'string' || !str.trim()) return null;
  const parts = str.split('/');
  if (parts.length === 1) {
    const n = Number(parts[0]);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0 && num > 0) {
      return num / den;
    }
  }
  return null;
}

/**
 * Format raw ffprobe JSON into a clean media info object.
 */
function formatProbeJson(filePath, parsed) {
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const fmt = parsed.format || {};
  const v = streams.find((s) => s.codec_type === 'video') || null;
  const a = streams.find((s) => s.codec_type === 'audio') || null;

  const fpsRaw = v ? (v.avg_frame_rate && v.avg_frame_rate !== '0/0' ? v.avg_frame_rate : v.r_frame_rate) : null;
  const fps = parseFraction(fpsRaw);
  const duration = Number(fmt.duration) || (v ? Number(v.duration) : 0) || 0;
  const videoDuration = v ? (Number(v.duration) || duration) : 0;
  const audioDuration = a ? (Number(a.duration) || duration) : 0;
  const nbFrames = v ? Number(v.nb_read_frames || v.nb_frames) : 0;

  return {
    path: filePath,
    duration,
    size: Number(fmt.size) || 0,
    bitrate: Number(fmt.bit_rate) || 0,
    formatName: fmt.format_name || null,
    video: v ? {
      codec: v.codec_name || null,
      profile: v.profile || null,
      width: Number(v.width) || 0,
      height: Number(v.height) || 0,
      fps,
      fpsRaw: fpsRaw || null,
      rFrameRate: v.r_frame_rate || null,
      pixFmt: v.pix_fmt || null,
      duration: videoDuration,
      frames: Number.isFinite(nbFrames) && nbFrames > 0 ? nbFrames : (fps && videoDuration > 0 ? Math.round(videoDuration * fps) : 0),
      colorSpace: v.color_space || null,
      colorRange: v.color_range || null,
    } : null,
    audio: a ? {
      codec: a.codec_name || null,
      sampleRate: Number(a.sample_rate) || 0,
      channels: Number(a.channels) || 0,
      bitrate: Number(a.bit_rate) || 0,
      duration: audioDuration,
    } : null,
  };
}

/**
 * Probe a video/audio file asynchronously with ffprobe.
 *
 * @param {string} filePath
 * @param {Object} [options]
 * @param {boolean} [options.countFrames=false] - Decode packets to get exact frame count (slower on long files)
 * @returns {Promise<Object>}
 */
function probeMedia(filePath, { countFrames = false } = {}) {
  if (!filePath || typeof filePath !== 'string') {
    return Promise.reject(new Error('probeMedia: filePath is required and must be a string.'));
  }
  return new Promise((resolve, reject) => {
    const args = [
      '-v', 'error',
      ...(countFrames ? ['-count_frames'] : []),
      '-show_format',
      '-show_streams',
      '-of', 'json',
      filePath,
    ];
    const proc = spawn(ffprobeBin(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (c) => { stdout += c.toString(); });
    proc.stderr.on('data', (c) => {
      stderr += c.toString();
      if (stderr.length > STDERR_CAP) stderr = stderr.slice(-STDERR_CAP);
    });
    proc.on('error', (err) => reject(new Error(`probeMedia: ffprobe error on ${filePath}: ${err.message}`)));
    proc.on('close', (code) => {
      if (code !== 0) {
        return reject(new Error(`probeMedia: ffprobe failed on ${filePath} (code ${code})\n${stderr.slice(-500)}`));
      }
      try {
        resolve(formatProbeJson(filePath, JSON.parse(stdout)));
      } catch (err) {
        reject(new Error(`probeMedia: failed to parse ffprobe output for ${filePath}: ${err.message}`));
      }
    });
  });
}

/**
 * Synchronous probeMedia variant. Returns null on error.
 */
function probeMediaSync(filePath, { countFrames = false, timeout = 15000 } = {}) {
  if (!filePath || typeof filePath !== 'string') return null;
  try {
    const args = [
      '-v', 'error',
      ...(countFrames ? ['-count_frames'] : []),
      '-show_format',
      '-show_streams',
      '-of', 'json',
      filePath,
    ];
    const r = spawnSync(ffprobeBin(), args, { encoding: 'utf-8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
    if (!r || r.error || r.status !== 0 || !r.stdout) return null;
    return formatProbeJson(filePath, JSON.parse(r.stdout));
  } catch {
    return null;
  }
}

/**
 * Inspect top-level MP4 boxes to check whether the moov atom precedes mdat
 * (i.e. +faststart is applied). Zero-spawn, reads only box headers.
 */
function isFaststart(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const total = fs.statSync(filePath).size;
    const head = Buffer.alloc(16);
    let off = 0;
    let moov = -1;
    let mdat = -1;
    for (let i = 0; i < 64 && off + 8 <= total; i++) {
      fs.readSync(fd, head, 0, 16, off);
      let size = head.readUInt32BE(0);
      const type = head.toString('latin1', 4, 8);
      if (size === 1 && off + 16 <= total) size = Number(head.readBigUInt64BE(8));
      else if (size === 0) size = total - off;
      if (size < 8) break;
      if (type === 'moov' && moov === -1) moov = i;
      if (type === 'mdat' && mdat === -1) mdat = i;
      off += size;
    }
    return moov >= 0 && mdat >= 0 && moov < mdat;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * Normalize path separators to forward slashes for ffmpeg filters and concat files.
 */
function toForwardSlashes(p) {
  return process.platform === 'win32' ? String(p).replace(/\\/g, '/') : String(p);
}

/**
 * Escape a value (such as a Windows file path or text string) for use inside
 * an ffmpeg -vf filter option (e.g. lut1d=file=..., drawtext=fontfile=...).
 */
function escapeFilterValue(value) {
  const level1 = String(value).replace(/[\\':]/g, (c) => `\\${c}`);
  return level1.replace(/[\\'[\],;]/g, (c) => `\\${c}`);
}

/**
 * Quote a string for an ffconcat file entry.
 */
function ffconcatQuote(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

module.exports = {
  probeMedia,
  probeMediaSync,
  parseFraction,
  isFaststart,
  toForwardSlashes,
  escapeFilterValue,
  ffconcatQuote,
  killProcessTree,
};
