/**
 * ffmpeg-render-pro - Parallel video rendering, timelapse processing,
 * seamless looping, multi-layer audio mixing, and GPU auto-detection.
 *
 * @module ffmpeg-render-pro
 */
const { renderParallel } = require('./core/parallel-renderer');
const { createEncoder } = require('./core/encoder');
const {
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
} = require('./core/gpu-detect');
const { getOptimalWorkers, getConfig, getResolutionTier, computeTotalFrames } = require('./core/config');
const { ffmpegBin, ffprobeBin } = require('./core/ffmpeg-bin');
const { probeMedia, probeMediaSync, isFaststart } = require('./core/probe');
const { PROFILES, getProfile, listProfiles } = require('./core/profiles');
const { processVideo } = require('./core/video-processor');
const { renderSequence } = require('./core/sequence-renderer');
const { buildLoop } = require('./core/loop-builder');
const { concatSegments } = require('./core/concat');
const { colorGrade, PRESETS: COLOR_PRESETS } = require('./core/color-grade');
const { mergeAudio, LOUDNESS_PRESETS } = require('./core/audio-merge');
const { mixAudio } = require('./core/audio-mixer');
const { startDashboard } = require('./core/dashboard-server');
const { ProgressTracker } = require('./core/progress');
const {
  saveCheckpoint,
  loadCheckpoint,
  restoreCheckpoint,
  generateCheckpoints,
  listCheckpoints,
  CHECKPOINT_INTERVAL,
} = require('./core/checkpoint');

module.exports = {
  // Core rendering
  renderParallel,
  createEncoder,

  // Video, sequence, loop, and audio pipelines
  processVideo,
  renderSequence,
  buildLoop,
  mixAudio,

  // Delivery profiles & probing
  PROFILES,
  getProfile,
  listProfiles,
  probeMedia,
  probeMediaSync,
  isFaststart,

  // GPU detection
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

  // Configuration
  getOptimalWorkers,
  getConfig,
  getResolutionTier,
  computeTotalFrames,

  // ffmpeg binary resolution (FFMPEG_RENDER_PRO_FFMPEG / _FFPROBE aware)
  ffmpegBin,
  ffprobeBin,

  // Post-processing
  concatSegments,
  colorGrade,
  COLOR_PRESETS,
  mergeAudio,
  LOUDNESS_PRESETS,

  // Dashboard
  startDashboard,
  ProgressTracker,

  // Checkpoints
  saveCheckpoint,
  loadCheckpoint,
  restoreCheckpoint,
  generateCheckpoints,
  listCheckpoints,
  CHECKPOINT_INTERVAL,
};
