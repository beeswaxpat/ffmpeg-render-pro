/**
 * Encoder - Pipe raw frames to ffmpeg for encoding
 *
 * Accepts raw frames (bgra, rgb24, yuv420p, etc.) via stdin pipe.
 * Supports CPU and GPU codecs, thread capping, BT.709 color tags,
 * optional faststart, and deadlock-free backpressure handling.
 */
const { spawn } = require('child_process');
const { getCodecArgs, BT709_COLOR_ARGS } = require('./gpu-detect');
const { ffmpegBin } = require('./ffmpeg-bin');

const STDERR_CAP = 8192;

/**
 * Create an ffmpeg encoder that accepts raw frames via stdin pipe.
 *
 * @param {Object} options
 * @param {number} options.width - Frame width
 * @param {number} options.height - Frame height
 * @param {number} options.fps - Framerate
 * @param {string} options.outputPath - Output file path
 * @param {string} [options.codec='libx264'] - Encoder name
 * @param {string[]} [options.codecArgs] - Prebuilt codec args (overrides codec/crf/cq/preset/threads)
 * @param {string} [options.pixelFormat='bgra'] - Input pixel format (bgra, rgb24, rgba, yuv420p)
 * @param {string} [options.outputPixelFormat='yuv420p'] - Output pixel format
 * @param {number} [options.crf=20] - CRF for CPU encoders
 * @param {number} [options.cq=20] - CQ for GPU encoders
 * @param {string} [options.preset] - Encoder preset override
 * @param {number} [options.threads] - Software encoder thread cap
 * @param {boolean} [options.faststart=true] - Write moov atom at front (set false for temp segments)
 * @param {boolean} [options.colorTags=true] - Tag output stream BT.709 limited range
 * @returns {{ writeFrame, finish, process, stdin }}
 */
function createEncoder(options) {
  const {
    width, height, fps, outputPath,
    codec = 'libx264',
    codecArgs: customCodecArgs,
    pixelFormat = 'bgra',
    outputPixelFormat = 'yuv420p',
    crf = 20,
    cq = 20,
    preset,
    threads,
    faststart = true,
    colorTags = true,
  } = options;

  const codecArgs = Array.isArray(customCodecArgs) && customCodecArgs.length > 0
    ? customCodecArgs
    : getCodecArgs(codec, { crf, cq, preset, threads });

  const args = [
    '-y',
    '-f', 'rawvideo',
    '-pixel_format', pixelFormat,
    '-video_size', `${width}x${height}`,
    '-framerate', String(fps),
    '-i', 'pipe:0',
    ...codecArgs,
    '-pix_fmt', outputPixelFormat,
    ...(colorTags ? BT709_COLOR_ARGS : []),
    ...(faststart ? ['-movflags', '+faststart'] : []),
    outputPath,
  ];

  const ffmpeg = spawn(ffmpegBin(), args, {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderrData = '';
  ffmpeg.stderr.on('data', (chunk) => {
    stderrData += chunk.toString();
    if (stderrData.length > STDERR_CAP) stderrData = stderrData.slice(-STDERR_CAP);
  });

  // Capture stream-level errors so writeFrame can surface them.
  let streamError = null;
  const onStreamError = (err) => { if (!streamError) streamError = err; };
  ffmpeg.stdin.on('error', onStreamError);

  // Track close state so writeFrame and finish never hang if ffmpeg exits early.
  let closed = false;
  let closeCode = null;
  ffmpeg.on('close', (code) => {
    closed = true;
    closeCode = code;
  });

  ffmpeg.on('error', (err) => {
    if (!streamError) streamError = err;
    if (process.env.FFMPEG_RENDER_PRO_DEBUG) {
      console.error('ffmpeg encoder error:', err.message);
    }
  });

  return {
    process: ffmpeg,
    stdin: ffmpeg.stdin,

    // Returns undefined on a successful synchronous write (no backpressure),
    // or a Promise that resolves on drain / rejects on stream error or early close.
    writeFrame(buffer) {
      if (streamError) return Promise.reject(streamError);
      if (closed) {
        return Promise.reject(new Error(`ffmpeg exited early with code ${closeCode}\n${stderrData.slice(-500)}`));
      }
      const ok = ffmpeg.stdin.write(buffer);
      if (ok) return undefined;
      return new Promise((resolve, reject) => {
        const onDrain = () => { cleanup(); resolve(); };
        const onError = (err) => { cleanup(); reject(err); };
        const onClose = (code) => {
          cleanup();
          reject(new Error(`ffmpeg exited during write with code ${code}\n${stderrData.slice(-500)}`));
        };
        const cleanup = () => {
          ffmpeg.stdin.off('drain', onDrain);
          ffmpeg.stdin.off('error', onError);
          ffmpeg.off('close', onClose);
        };
        ffmpeg.stdin.once('drain', onDrain);
        ffmpeg.stdin.once('error', onError);
        ffmpeg.once('close', onClose);
      });
    },

    finish() {
      return new Promise((resolve, reject) => {
        if (closed) {
          if (closeCode === 0) resolve();
          else reject(new Error(`ffmpeg exited with code ${closeCode}\n${stderrData.slice(-500)}`));
          return;
        }
        ffmpeg.once('close', (code) => {
          if (code === 0) {
            resolve();
          } else {
            reject(new Error(`ffmpeg exited with code ${code}\n${stderrData.slice(-500)}`));
          }
        });
        try {
          ffmpeg.stdin.end();
        } catch (err) {
          reject(err);
        }
      });
    },
  };
}

module.exports = { createEncoder };
