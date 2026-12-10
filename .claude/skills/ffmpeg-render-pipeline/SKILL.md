---
name: ffmpeg-render-pipeline
description: Use when rendering or processing video or audio with ffmpeg - parallel rendering, GPU encoding, optical-flow timelapses, image sequences, long-form crossfade loops, multi-layer audio mixing, checkpoints, live dashboards, color grading, and YouTube-optimized output. Trigger on any video/audio render task.
argument-hint: [task-description]
---

# ffmpeg-render-pro Reference (v1.6.0)

Use `ffmpeg-render-pro` for video processing, timelapses, image sequences, long-form ambient/sleep loops, multi-layer audio mixing, color grading, and parallel JS frame rendering.

Check availability with `ffmpeg-render-pro version` (or `npx ffmpeg-render-pro version`; in a repo checkout use `node bin/ffmpeg-render-pro.js`). Requires Node.js >= 18 and `ffmpeg` on PATH (or `FFMPEG_RENDER_PRO_FFMPEG` / `FFMPEG_RENDER_PRO_FFPROBE`).

## Everyday Commands

```bash
# Vertical Short with parallel optical flow + GPU + live dashboard
ffmpeg-render-pro process raw.mp4 --profile=yt-short --target-duration=60 --interpolate=mci --output=short.mp4

# Image folder to MP4 with .cube LUT and target size cap
ffmpeg-render-pro sequence ./frames --fps=30 --lut=curve.cube --max-mb=10 --output=timelapse.mp4

# Seamless 1-hour or 8-hour loop (crossfades seam once, then instant -c copy)
ffmpeg-render-pro loop rain.mp4 --duration=3600 --crossfade=3 --output=rain-1hr.mp4

# 3-layer ambient audio mix (no volume crushing, limiter, YouTube LUFS)
ffmpeg-render-pro mix-audio --video=rain-1hr.mp4 --layer=rain.wav:1.0 --layer=wind.wav:0.45 --accent=chime.wav:180:0.16 --loudness=ambient --output=final.mp4

# Grade with preset (noir, warm, cool, cinematic, vintage, lunar, solar, deep-space) or .cube LUT
ffmpeg-render-pro grade raw.mp4 --preset=lunar --gpu --output=graded.mp4

# Mux audio onto video (video stream-copied, 2-pass linear loudnorm)
ffmpeg-render-pro merge-audio graded.mp4 track.mp3 --normalize --two-pass --loudness=shorts --output=final.mp4

# Stream-copy concat / media probe / list profiles
ffmpeg-render-pro concat part1.mp4 part2.mp4 --output=joined.mp4
ffmpeg-render-pro probe final.mp4
ffmpeg-render-pro profiles

# Procedural JS frame rendering
ffmpeg-render-pro benchmark
ffmpeg-render-pro init my-worker.js
ffmpeg-render-pro render my-worker.js --profile=yt-short --gpu --duration=30 --output=out.mp4
```

## Core Rules

1. **Pre-scale before heavy filters:** `processVideo` always scales/crops to target dimensions before running `minterpolate` or color grading.
2. **Use GPU when available:** `detectGPU()` validates hardware encoders (NVENC, VideoToolbox, AMF, VA-API, QSV) at 256x256 and probes concurrent session capacity (`maxSessions`, e.g. 8 on modern GeForce drivers). `processVideo`, `renderSequence`, and `buildLoop` use GPU automatically (`--cpu` forces `libx264`). `renderParallel` defaults to CPU `libx264` for deterministic `framemd5` output and switches to parallel GPU with `--gpu` / `useGpu: true`.
3. **BT.709 + faststart everywhere:** Final outputs are tagged BT.709 limited range (`-colorspace bt709`) with `-movflags +faststart`. Temp parallel segments omit `+faststart` to avoid extra disk rewrites.
4. **One heavy render at a time:** Sequential jobs beat competing for cores and VRAM.
5. **Audio mixing rules:** `mixAudio` uses `amix normalize=0`, `alimiter=limit=0.95`, and YouTube loudness targets (`shorts` -14 LUFS, `ambient` -22 LUFS, `sleep` -24 LUFS). Use `twoPass: true` on `mergeAudio` for quiet ambient tracks so loudnorm never pumps.

## Delivery Profiles (`--profile=<name>`)

| Profile | Size | FPS | Loudness |
|---|---|---|---|
| `yt-short` | 1080x1920 | 30 | -14 LUFS |
| `yt-short-60` | 1080x1920 | 60 | -14 LUFS |
| `yt-ambient` | 1920x1080 | 30 | -22 LUFS |
| `yt-1080p` | 1920x1080 | 60 | -14 LUFS |
| `yt-4k` | 3840x2160 | 30 | -14 LUFS |
| `web-loop` | 1024x1024 | 24 | -22 LUFS |

## Library API

```js
const {
  processVideo, renderSequence, buildLoop, mixAudio,
  renderParallel, createEncoder, colorGrade, COLOR_PRESETS,
  mergeAudio, LOUDNESS_PRESETS, concatSegments,
  probeMedia, probeMediaSync, isFaststart,
  PROFILES, getProfile, listProfiles,
  detectGPU, getConfig, getEncoderIO, getCodecArgs, probeMaxSessions,
  startDashboard, ProgressTracker,
  saveCheckpoint, loadCheckpoint, restoreCheckpoint, generateCheckpoints,
  ffmpegBin, ffprobeBin,
} = require('ffmpeg-render-pro');
```

## MCP Server (12 tools)

`detect_gpu`, `system_info`, `probe_video`, `process_video`, `render_sequence`, `build_loop`, `render_video`, `get_worker_template`, `color_grade`, `merge_audio`, `mix_audio`, `concat_videos`.
