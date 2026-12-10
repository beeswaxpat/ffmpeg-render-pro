/**
 * Output Profiles - Ready-made delivery targets for YouTube, Shorts, and web
 *
 * Keeps common resolution, framerate, quality, and loudness choices in one
 * place so CLI, API, and MCP callers do not have to repeat magic numbers.
 */

const PROFILES = {
  'yt-short': {
    name: 'yt-short',
    width: 1080,
    height: 1920,
    fps: 30,
    crf: 18,
    cq: 18,
    encoderPreset: 'fast',
    loudnessTarget: 'shorts',
    audioBitrate: 320,
    colorTags: true,
    description: 'YouTube Shorts / Reels / TikTok (1080x1920 vertical, 30fps, -14 LUFS)',
  },
  'yt-short-60': {
    name: 'yt-short-60',
    width: 1080,
    height: 1920,
    fps: 60,
    crf: 18,
    cq: 18,
    encoderPreset: 'fast',
    loudnessTarget: 'shorts',
    audioBitrate: 320,
    colorTags: true,
    description: 'Smooth 60fps vertical Short (1080x1920, 60fps, -14 LUFS)',
  },
  'yt-ambient': {
    name: 'yt-ambient',
    width: 1920,
    height: 1080,
    fps: 30,
    crf: 19,
    cq: 19,
    encoderPreset: 'fast',
    loudnessTarget: 'ambient',
    audioBitrate: 320,
    colorTags: true,
    description: 'YouTube long-form ambient / sleep video (1920x1080, 30fps, -22 LUFS)',
  },
  'yt-1080p': {
    name: 'yt-1080p',
    width: 1920,
    height: 1080,
    fps: 60,
    crf: 18,
    cq: 18,
    encoderPreset: 'fast',
    loudnessTarget: 'youtube',
    audioBitrate: 320,
    colorTags: true,
    description: 'YouTube 1080p60 standard (1920x1080, 60fps, -14 LUFS)',
  },
  'yt-4k': {
    name: 'yt-4k',
    width: 3840,
    height: 2160,
    fps: 30,
    crf: 18,
    cq: 18,
    encoderPreset: 'fast',
    loudnessTarget: 'youtube',
    audioBitrate: 320,
    colorTags: true,
    description: 'YouTube 4K UHD (3840x2160, 30fps, -14 LUFS)',
  },
  'web-loop': {
    name: 'web-loop',
    width: 1024,
    height: 1024,
    fps: 24,
    crf: 23,
    cq: 23,
    encoderPreset: 'medium',
    loudnessTarget: 'ambient',
    audioBitrate: 192,
    colorTags: true,
    maxBytes: 10 * 1024 * 1024,
    description: 'Square web embed loop (1024x1024, 24fps, compact bitrate)',
  },
};

/**
 * Look up a profile by name. Throws a helpful error if unknown.
 */
function getProfile(name) {
  if (!name || typeof name !== 'string') {
    throw new Error(`Unknown profile "${name}". Available: ${Object.keys(PROFILES).join(', ')}`);
  }
  const key = name.trim().toLowerCase();
  const profile = PROFILES[key];
  if (!profile) {
    throw new Error(`Unknown profile "${name}". Available: ${Object.keys(PROFILES).join(', ')}`);
  }
  return { ...profile };
}

/**
 * List all available profile objects.
 */
function listProfiles() {
  return Object.values(PROFILES).map((p) => ({ ...p }));
}

module.exports = { PROFILES, getProfile, listProfiles };
