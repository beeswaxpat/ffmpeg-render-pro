![ffmpeg-render-pro](https://raw.githubusercontent.com/beeswaxpat/ffmpeg-render-pro/main/assets/banner.svg)

# ffmpeg-render-pro

[![npm version](https://img.shields.io/npm/v/ffmpeg-render-pro.svg)](https://www.npmjs.com/package/ffmpeg-render-pro)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform: Cross-platform](https://img.shields.io/badge/Platform-Win%20%7C%20Mac%20%7C%20Linux-brightgreen)](https://github.com/beeswaxpat/ffmpeg-render-pro)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![MCP Server](https://img.shields.io/badge/MCP-Server-purple)](https://modelcontextprotocol.io)

Parallel FFmpeg toolkit for Node.js. Turn clips into smooth vertical Shorts, convert image folders into MP4s, stretch ambient footage into 1-hour or 8-hour loops, mix multi-layer audio or render frames from JavaScript across parallel workers with GPU auto-detection and a local progress dashboard.

Ships as a CLI, a Node library and an MCP server (12 tools). Requires Node.js 18+ and [ffmpeg](https://ffmpeg.org/download.html). Built by [Beeswax Pat](https://github.com/beeswaxpat) under the MIT license.

## Copy-paste examples

Run with `npx` right away, or install globally with `npm install -g ffmpeg-render-pro`.

```bash
# 1. Turn a landscape clip into a smooth 60s vertical YouTube Short (parallel optical flow + GPU)
npx ffmpeg-render-pro process raw.mp4 --profile=yt-short --target-duration=60 --interpolate=mci --output=short.mp4

# 2. Turn a folder of images into a 30fps MP4 with a .cube LUT and a 10 MB size ceiling
npx ffmpeg-render-pro sequence ./frames --fps=30 --lut=curve.cube --max-mb=10 --output=timelapse.mp4

# 3. Stretch a short clip into a 1-hour loop (crossfades the seam once, then stream-copies in seconds)
npx ffmpeg-render-pro loop rain.mp4 --duration=3600 --crossfade=3 --output=rain-1hr.mp4

# 4. Mix two ambient bed tracks + a sparse accent onto a video (no volume crushing, YouTube loudness)
npx ffmpeg-render-pro mix-audio --video=rain-1hr.mp4 --layer=rain.wav:1.0 --layer=wind.wav:0.45 --accent=chime.wav:180:0.16 --loudness=ambient --output=final.mp4

# 5. Render frames from JavaScript across parallel workers with the live browser dashboard
npx ffmpeg-render-pro benchmark
npx ffmpeg-render-pro init my-worker.js
npx ffmpeg-render-pro render my-worker.js --profile=yt-short --gpu --duration=10 --output=out.mp4
```

## Delivery profiles

Pass `--profile=<name>` on `process`, `sequence`, `render` or `benchmark`. Any explicit `--width`, `--height`, `--fps` or `--crf` overrides the profile.

| Profile | Size | FPS | Loudness | Use |
|---|---|---|---|---|
| `yt-short` | 1080x1920 | 30 | -14 LUFS | YouTube Shorts, Reels, TikTok |
| `yt-short-60` | 1080x1920 | 60 | -14 LUFS | Smooth 60fps vertical Shorts |
| `yt-ambient` | 1920x1080 | 30 | -22 LUFS | Long-form ambient and sleep videos |
| `yt-1080p` | 1920x1080 | 60 | -14 LUFS | Standard 1080p60 YouTube |
| `yt-4k` | 3840x2160 | 30 | -14 LUFS | 4K UHD YouTube |
| `web-loop` | 1024x1024 | 24 | -22 LUFS | Compact square web embed loops |

## CLI commands

| Command | What it does |
|---|---|
| `process <video>` | Parallel resize/crop, speed/timelapse (`--target-duration` / `--speed`), optical flow (`--interpolate=mci\|blend`), `.cube` LUT and color presets |
| `sequence <dir>` | Natural-sorted image folder to MP4, optional `.cube` LUT and `--max-mb` CRF auto-tuning |
| `loop <video>` | Crossfade loop seam once, then repeat to `--duration` via instant `-c copy` |
| `mix-audio` | Multi-layer audio mixer (`--layer=path:vol`, `--accent=path:sec:vol`, optional `--video=...`) |
| `grade <video>` | Apply a preset (`noir`, `warm`, `cool`, `cinematic`, `vintage`, `lunar`, `solar`, `deep-space`), `.cube` LUT or custom `-vf` |
| `merge-audio <v> <a>` | Mux audio onto video without re-encoding video (`--normalize`, `--two-pass`, `--loudness=shorts\|ambient`, `--fade-in`, `--fade-out`) |
| `concat <a...> --output=out.mp4` | Stream-copy join matching MP4 files (probed with ffprobe by default) |
| `probe <file>` | Print duration, size, video/audio streams, color space and MP4 faststart status (`--json` for scripts) |
| `profiles` | List delivery profiles |
| `init [my-worker.js]` | Write a starter frame worker where only `renderFrame(frameNum, buffer)` needs editing |
| `render <worker.js>` | Parallel worker-thread frame render (`--gpu` uses detected hardware encoder up to its concurrent session cap) |
| `benchmark` | 5-second test render with the bundled worker and live dashboard |
| `info` / `detect-gpu` | Show CPU, RAM, FFmpeg version, hardware encoder and tested concurrent GPU session count |

Dashboard flags on `process`, `render` and `benchmark`: `--no-dashboard`, `--no-open`, `--port=8080`, `--linger-ms=0`.

## Node API

```js
const {
  processVideo, renderSequence, buildLoop, mixAudio,
  renderParallel, createEncoder, colorGrade, mergeAudio, concatSegments,
  detectGPU, getConfig, getProfile, probeMedia, isFaststart,
  saveCheckpoint, loadCheckpoint, restoreCheckpoint, generateCheckpoints,
} = require('ffmpeg-render-pro');

// Parallel optical-flow vertical Short on GPU
await processVideo({
  inputPath: 'nasa-moon.mp4',
  outputPath: 'moon-short.mp4',
  start: 20, duration: 23.6, targetDuration: 60,
  width: 1080, height: 1920, fps: 30,
  interpolate: 'mci', preset: 'lunar',
  dashboardLingerMs: 0,
});

// Stretch a 10-minute recording into an 8-hour crossfaded loop in seconds
await buildLoop({
  inputPath: 'rain-10m.mp4',
  outputPath: 'rain-8hr.mp4',
  targetDuration: 28800,
  crossfade: 3,
});
```

Every output is tagged BT.709 limited range (`-colorspace bt709`) with `-movflags +faststart` so YouTube and browsers display dark scenes without color shift or playback delay. Intermediate parallel segments skip `+faststart` to avoid double disk writes.

## MCP server (for AI agents)

12 stdio tools for any MCP-compatible client.

```json
{
  "mcpServers": {
    "ffmpeg-render-pro": {
      "command": "npx",
      "args": ["--yes", "--package=ffmpeg-render-pro", "ffmpeg-render-pro-mcp"]
    }
  }
}
```

Tools: `detect_gpu`, `system_info`, `probe_video`, `process_video`, `render_sequence`, `build_loop`, `render_video`, `get_worker_template`, `color_grade`, `merge_audio`, `mix_audio`, `concat_videos`.

Every tool returns `structuredContent` matching its `outputSchema`. `stdout` carries only JSON-RPC frames.

## Environment variables

```bash
FFMPEG_RENDER_PRO_FFMPEG=/opt/ffmpeg/bin/ffmpeg     # ffmpeg binary if not on PATH
FFMPEG_RENDER_PRO_FFPROBE=/opt/ffmpeg/bin/ffprobe   # optional; sibling ffprobe is auto-derived
FFMPEG_RENDER_PRO_CACHE_DIR=~/.ffmpeg-render-pro    # GPU probe cache directory (7-day TTL)
FFMPEG_RENDER_PRO_DEBUG=1                           # full stack traces on CLI errors
```

## Notes

- **GPU concurrency:** `detectGPU()` validates your hardware encoder (NVENC, VideoToolbox, AMF, VA-API, QSV) with a 256x256 real-args encode and probes how many concurrent GPU sessions your card handles (e.g. 8 on modern GeForce drivers). `processVideo` and `buildLoop` use GPU by default; `renderParallel` defaults to CPU `libx264` for deterministic `framemd5` output and switches to GPU when you pass `--gpu` / `useGpu: true`.
- **Security:** Releases publish from GitHub Actions via npm OIDC trusted publishing with provenance attestation. The dashboard binds to `127.0.0.1` only with zero network calls or telemetry. `render_video` executes the worker script you pass, and custom FFmpeg filter strings can read local files; run with trusted scripts and inputs.

## Built with ffmpeg-render-pro

- **[1950s Television](https://1950stelevision.com/)**: Over 1,200 hours of public-domain 1950s broadcasts mastered to monochrome 4:3 HLS (`-16 LUFS` mono AAC, black-bar crop detection) across 12 synchronized VHF channels using `ffmpeg-render-pro` primitives (`detectGPU`, `probeMedia`, `ProgressTracker` and the live dashboard). ([watch live](https://1950stelevision.com/) · [mastering notes](https://1950stelevision.com/about/))
