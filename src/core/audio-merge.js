/**
 * Audio Merge - Combine video with audio track
 *
 * Merges audio into video with stream-loop for short audio files,
 * configurable loudness normalization (single-pass or 2-pass linear),
 * optional fade-in/out, and zero video re-encoding.
 */
const { spawn } = require('child_process');
const { ffmpegBin } = require('./ffmpeg-bin');
const { probeMedia } = require('./probe');

const STDERR_CAP = 8192;

const LOUDNESS_PRESETS = {
  shorts:  { I: -14, TP: -1.5, LRA: 11 },
  ambient: { I: -22, TP: -2,   LRA: 7 },
  youtube: { I: -14, TP: -1.5, LRA: 11 },
  sleep:   { I: -24, TP: -2,   LRA: 7 },
};

function resolveLoudness(loudnessTarget) {
  if (typeof loudnessTarget === 'number' && Number.isFinite(loudnessTarget)) {
    return { I: loudnessTarget, TP: -1.5, LRA: 9 };
  }
  if (typeof loudnessTarget === 'string' && LOUDNESS_PRESETS[loudnessTarget.toLowerCase()]) {
    return LOUDNESS_PRESETS[loudnessTarget.toLowerCase()];
  }
  return LOUDNESS_PRESETS.ambient;
}

/**
 * Run pass 1 of ffmpeg loudnorm to measure true integrated loudness of an audio file.
 */
function measureLoudness(audioPath, target) {
  return new Promise((resolve, reject) => {
    const args = [
      '-nostdin', '-i', audioPath,
      '-af', `loudnorm=I=${target.I}:TP=${target.TP}:LRA=${target.LRA}:print_format=json`,
      '-f', 'null', process.platform === 'win32' ? 'NUL' : '/dev/null',
    ];
    const proc = spawn(ffmpegBin(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (c) => {
      stderr += c.toString();
      if (stderr.length > STDERR_CAP * 2) stderr = stderr.slice(-STDERR_CAP * 2);
    });
    proc.on('error', (err) => reject(new Error(`Loudness measure error: ${err.message}`)));
    proc.on('close', (code) => {
      if (code !== 0) {
        return reject(new Error(`Loudness measure failed (code ${code})\n${stderr.slice(-500)}`));
      }
      const match = stderr.match(/\{[\s\S]*"input_i"[\s\S]*\}/);
      if (!match) return resolve(null);
      try {
        resolve(JSON.parse(match[0]));
      } catch {
        resolve(null);
      }
    });
  });
}

/**
 * Merge video with audio file (video is stream-copied, never re-encoded).
 *
 * @param {Object} options
 * @param {string} options.videoPath - Input video file
 * @param {string} options.audioPath - Input audio file
 * @param {string} options.outputPath - Output file path
 * @param {number} [options.bitrate=320] - Audio bitrate in kbps
 * @param {boolean} [options.loop=true] - Loop audio if shorter than video
 * @param {boolean} [options.normalize=false] - Apply loudness normalization
 * @param {string|number} [options.loudnessTarget='ambient'] - 'ambient' (-22), 'shorts' (-14), 'sleep' (-24), or numeric LUFS
 * @param {boolean} [options.twoPass=false] - Use two-pass linear loudnorm (prevents volume pumping on ambient audio)
 * @param {number} [options.fadeIn=0] - Fade-in duration in seconds
 * @param {number} [options.fadeOut=0] - Fade-out duration in seconds (applied at end of video)
 * @param {boolean} [options.padShort=false] - When loop is false, pad short audio with silence instead of truncating video
 * @returns {Promise<void>}
 */
async function mergeAudio(options) {
  const {
    videoPath, audioPath, outputPath,
    bitrate = 320,
    loop = true,
    normalize = false,
    loudnessTarget = 'ambient',
    twoPass = false,
    fadeIn = 0,
    fadeOut = 0,
    padShort = false,
  } = options;

  for (const [name, val] of [['videoPath', videoPath], ['audioPath', audioPath], ['outputPath', outputPath]]) {
    if (!val || typeof val !== 'string') {
      throw new Error(`mergeAudio: ${name} is required and must be a string.`);
    }
  }

  const filters = [];

  if (normalize) {
    const target = resolveLoudness(loudnessTarget);
    let measured = null;
    if (twoPass) {
      measured = await measureLoudness(audioPath, target).catch(() => null);
    }
    if (measured && Number.isFinite(Number(measured.input_i))) {
      filters.push(
        `loudnorm=I=${target.I}:TP=${target.TP}:LRA=${target.LRA}` +
        `:measured_I=${measured.input_i}:measured_LRA=${measured.input_lra}` +
        `:measured_TP=${measured.input_tp}:measured_thresh=${measured.input_thresh}` +
        `:offset=${measured.target_offset}:linear=true`
      );
    } else {
      filters.push(`loudnorm=I=${target.I}:TP=${target.TP}:LRA=${target.LRA}`);
    }
  }

  if (fadeIn > 0) {
    filters.push(`afade=t=in:st=0:d=${fadeIn}`);
  }

  let videoDuration = 0;
  if (fadeOut > 0 || (!loop && padShort)) {
    const info = await probeMedia(videoPath).catch(() => null);
    videoDuration = info?.duration || 0;
  }

  if (!loop && padShort) {
    filters.push('apad');
  }

  if (fadeOut > 0 && videoDuration > fadeOut) {
    const start = Math.max(0, videoDuration - fadeOut);
    filters.push(`afade=t=out:st=${start.toFixed(3)}:d=${fadeOut}`);
  }

  return new Promise((resolve, reject) => {
    const args = ['-y', '-i', videoPath];

    if (loop) {
      args.push('-stream_loop', '-1');
    }
    args.push('-i', audioPath);

    args.push('-map', '0:v:0', '-map', '1:a:0');
    args.push('-c:v', 'copy');

    if (filters.length > 0) {
      args.push('-af', filters.join(','));
    }

    args.push(
      '-c:a', 'aac',
      '-b:a', `${bitrate}k`,
      '-shortest',
      '-movflags', '+faststart',
      outputPath,
    );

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
        reject(new Error(`Audio merge failed (code ${code})\n${stderrData.slice(-500)}`));
      }
    });

    ffmpeg.on('error', (err) => {
      reject(new Error(`Audio merge error: ${err.message}`));
    });
  });
}

module.exports = { mergeAudio, LOUDNESS_PRESETS, resolveLoudness, measureLoudness };
