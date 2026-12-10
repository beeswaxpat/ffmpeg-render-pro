#!/usr/bin/env node
/**
 * ffmpeg-render-pro MCP Server
 *
 * Exposes the ffmpeg-render-pro toolkit as 12 Model Context Protocol tools
 * over stdio transport.
 *
 * Tools:
 *   detect_gpu          - Probe hardware encoders + concurrent GPU session capacity
 *   system_info         - System capabilities (workers, RAM, CPU, GPU, ffmpeg)
 *   probe_video         - Inspect media resolution, fps, duration, audio, faststart
 *   render_video        - Parallel code-driven frame render (worker_script)
 *   get_worker_template - Worker contract + starter/reference worker source
 *   process_video       - Parallel video resize, timelapse/speed, optical-flow, grade/LUT
 *   render_sequence     - Image sequence to MP4 (optional LUT, per-frame labels, max bytes)
 *   build_loop          - Seamless crossfaded long-form loop (1h, 8h, etc.)
 *   color_grade         - Apply presets, .cube LUTs, or custom -vf filters
 *   merge_audio         - Combine video + audio (video stream-copied, 1/2-pass loudnorm)
 *   mix_audio           - Multi-layer ambient audio mixer (bed + background + accents)
 *   concat_videos       - Stream-copy concatenate multiple video files
 *
 * Protocol hygiene: stdout is strictly JSON-RPC. All console output routes to stderr.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

const toStderr = console.error.bind(console);
console.log = toStderr;
console.info = toStderr;
console.warn = toStderr;

const { detectGPU, checkFFmpeg, validateResolution } = require('./core/gpu-detect');
const { getConfig } = require('./core/config');
const { renderParallel } = require('./core/parallel-renderer');
const { processVideo } = require('./core/video-processor');
const { renderSequence } = require('./core/sequence-renderer');
const { buildLoop } = require('./core/loop-builder');
const { colorGrade, PRESETS } = require('./core/color-grade');
const { mergeAudio } = require('./core/audio-merge');
const { mixAudio } = require('./core/audio-mixer');
const { concatSegments } = require('./core/concat');
const { probeMedia, isFaststart } = require('./core/probe');
const { PROFILES, getProfile } = require('./core/profiles');
const path = require('path');
const fs = require('fs');

let pkgVersion = '0.0.0';
try {
  pkgVersion = require('../package.json').version || pkgVersion;
} catch {}

const server = new McpServer({
  name: 'ffmpeg-render-pro',
  version: pkgVersion,
});

// ── Shared helpers ──────────────────────────────────────────────────

function errorResult(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

function okResult(text, structuredContent) {
  return { content: [{ type: 'text', text }], structuredContent };
}

function ffmpegGate() {
  const ffmpeg = checkFFmpeg();
  if (!ffmpeg.available) return errorResult(`Error: ${ffmpeg.error}`);
  return null;
}

function readRenderProgress(previewDir) {
  let global;
  try {
    global = JSON.parse(fs.readFileSync(path.join(previewDir, 'global.json'), 'utf-8'));
  } catch {
    return null;
  }
  const phase = global.phase || 'rendering';
  const detail = global.phaseDetail || phase;
  let pct = 0;
  if (phase === 'complete') {
    pct = 100;
  } else {
    const total = Number(global.totalFrames);
    const numWorkers = Number(global.numWorkers);
    if (Number.isFinite(total) && total > 0 && Number.isFinite(numWorkers) && numWorkers > 0) {
      let rendered = 0;
      for (let i = 0; i < numWorkers; i++) {
        try {
          const w = JSON.parse(fs.readFileSync(path.join(previewDir, `worker-${i}.json`), 'utf-8'));
          rendered += Number(w.framesRendered) || 0;
        } catch {}
      }
      pct = Math.min(99, Math.round((rendered / total) * 1000) / 10);
    }
  }
  return { pct, message: `${phase}: ${detail}` };
}

const PRESET_NAMES = Object.keys(PRESETS);
const PROFILE_NAMES = Object.keys(PROFILES);

// ── Tool 1: detect_gpu ──────────────────────────────────────────────
server.registerTool(
  'detect_gpu',
  {
    title: 'Detect GPU Encoders',
    description: 'Detect the best available hardware video encoder on this machine and how many concurrent GPU encoding sessions it supports. Probes NVENC, VideoToolbox, AMF, VA-API, and QSV with a 1-frame validation encode and falls back to CPU (libx264). Results are cached for 7 days in ~/.ffmpeg-render-pro/gpu-cache.json.',
    inputSchema: {
      force_mode: z.enum(['auto', 'cpu', 'gpu']).default('auto').describe('auto probes hardware then falls back to CPU. cpu skips probing and returns libx264. gpu fails if no hardware encoder is found.'),
    },
    outputSchema: {
      h264: z.string().describe('Best available H.264 encoder name'),
      hevc: z.string().nullable().describe('Best available HEVC encoder name, or null'),
      isGpu: z.boolean().describe('True when a hardware encoder validated'),
      maxSessions: z.number().int().describe('Safe concurrent GPU encoding sessions (0 on CPU-only)'),
      label: z.string().describe('Human-readable label of the selected encoder'),
      all: z.array(z.object({
        name: z.string(),
        label: z.string(),
        codec: z.string(),
      })).describe('All validated encoders including the CPU fallback'),
      ffmpegVersion: z.string().describe('Detected ffmpeg version string'),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ force_mode }) => {
    try {
      const gate = ffmpegGate();
      if (gate) return gate;
      const ffmpeg = checkFFmpeg();

      const forceEncoder = force_mode === 'auto' ? undefined : force_mode;
      const result = detectGPU({ force: true, verbose: false, forceEncoder });

      const text = [
        `GPU Detection Results:`,
        `  H.264 encoder: ${result.h264} (${result.label})`,
        `  HEVC encoder:  ${result.hevc || 'not available'}`,
        `  GPU available: ${result.isGpu ? 'YES' : 'NO (CPU fallback)'}`,
        `  GPU sessions:  ${result.maxSessions || 0}`,
        `  All encoders:  ${result.all.map(e => e.name).join(', ')}`,
        `  ffmpeg version: ${ffmpeg.version}`,
      ].join('\n');

      return okResult(text, {
        h264: result.h264,
        hevc: result.hevc ?? null,
        isGpu: result.isGpu,
        maxSessions: result.maxSessions || 0,
        label: result.label,
        all: result.all.map(e => ({ name: e.name, label: e.label, codec: e.codec })),
        ffmpegVersion: ffmpeg.version || 'unknown',
      });
    } catch (error) {
      return errorResult(`Error: ${error.message}`);
    }
  }
);

// ── Tool 2: system_info ─────────────────────────────────────────────
server.registerTool(
  'system_info',
  {
    title: 'Get Render System Capabilities',
    description: 'Get render system capabilities: CPU cores, RAM, recommended parallel worker count for a resolution, detected GPU encoder, concurrent GPU sessions, and ffmpeg version.',
    inputSchema: {
      width: z.number().int().min(1).max(7680).default(1920).describe('Target render width in pixels. Default 1920, max 7680.'),
      height: z.number().int().min(1).max(4320).default(1080).describe('Target render height in pixels. Default 1080, max 4320.'),
    },
    outputSchema: {
      platform: z.string(),
      arch: z.string(),
      cpuCores: z.number().int(),
      totalRamMB: z.number(),
      freeRamMB: z.number(),
      ffmpegVersion: z.string(),
      gpuLabel: z.string(),
      isGpu: z.boolean(),
      gpuMaxSessions: z.number().int(),
      workers: z.number().int(),
      threadsPerWorker: z.number().int(),
      tier: z.string(),
      segmentCodec: z.string(),
      finalCodec: z.string(),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ width, height }) => {
    try {
      const gate = ffmpegGate();
      if (gate) return gate;
      const ffmpeg = checkFFmpeg();

      validateResolution(width, height);
      const gpu = detectGPU();
      const config = getConfig({ width, height, gpuResult: gpu });

      const text = [
        `System Info:`,
        `  Platform:      ${config.system.platform} (${config.system.arch})`,
        `  CPU cores:     ${config.system.cpuCores}`,
        `  RAM:           ${config.system.totalRamMB}MB total, ${config.system.freeRamMB}MB free`,
        `  ffmpeg:        ${ffmpeg.version}`,
        `  GPU encoder:   ${config.gpuLabel} (${config.gpuMaxSessions} concurrent sessions)`,
        `  Workers:       ${config.workers} (for ${config.tier} @ ${width}x${height})`,
        `  Segment codec: ${config.segmentCodec}`,
        `  Final codec:   ${config.finalCodec}`,
      ].join('\n');

      return okResult(text, {
        platform: config.system.platform,
        arch: config.system.arch,
        cpuCores: config.system.cpuCores,
        totalRamMB: config.system.totalRamMB,
        freeRamMB: config.system.freeRamMB,
        ffmpegVersion: ffmpeg.version || 'unknown',
        gpuLabel: config.gpuLabel,
        isGpu: config.isGpu,
        gpuMaxSessions: config.gpuMaxSessions,
        workers: config.workers,
        threadsPerWorker: config.threadsPerWorker,
        tier: config.tier,
        segmentCodec: config.segmentCodec,
        finalCodec: config.finalCodec,
      });
    } catch (error) {
      return errorResult(`Error: ${error.message}`);
    }
  }
);

// ── Tool 3: probe_video ─────────────────────────────────────────────
server.registerTool(
  'probe_video',
  {
    title: 'Probe Video or Audio File',
    description: 'Inspect a local video or audio file with ffprobe and return its duration, size, video codec/resolution/fps/pixel format/color space, audio stream info, and MP4 faststart status. Read-only.',
    inputSchema: {
      file_path: z.string().describe('Path to the media file to inspect.'),
      count_frames: z.boolean().default(false).describe('Decode packets for exact frame count (slower on long files). Default false.'),
    },
    outputSchema: {
      path: z.string(),
      duration: z.number(),
      size: z.number(),
      faststart: z.boolean().nullable(),
      video: z.object({
        codec: z.string().nullable(),
        width: z.number(),
        height: z.number(),
        fps: z.number().nullable(),
        pixFmt: z.string().nullable(),
        frames: z.number(),
        colorSpace: z.string().nullable(),
      }).nullable(),
      audio: z.object({
        codec: z.string().nullable(),
        sampleRate: z.number(),
        channels: z.number(),
      }).nullable(),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ file_path, count_frames }) => {
    try {
      const gate = ffmpegGate();
      if (gate) return gate;
      const resolved = path.resolve(file_path);
      if (!fs.existsSync(resolved)) return errorResult(`Error: File not found: ${resolved}`);

      const info = await probeMedia(resolved, { countFrames: count_frames });
      const faststart = path.extname(resolved).toLowerCase() === '.mp4' ? isFaststart(resolved) : null;

      const lines = [
        `Media Probe: ${resolved}`,
        `  Duration: ${info.duration.toFixed(2)}s | Size: ${(info.size / 1048576).toFixed(2)} MB`,
      ];
      if (info.video) {
        lines.push(`  Video:    ${info.video.codec} ${info.video.width}x${info.video.height} @ ${info.video.fps ? info.video.fps.toFixed(2) : '?'}fps (${info.video.pixFmt || '?'})`);
      }
      if (info.audio) {
        lines.push(`  Audio:    ${info.audio.codec} ${info.audio.channels}ch @ ${info.audio.sampleRate}Hz`);
      }
      if (faststart !== null) lines.push(`  Faststart: ${faststart ? 'yes' : 'no'}`);

      return okResult(lines.join('\n'), {
        path: resolved,
        duration: info.duration,
        size: info.size,
        faststart,
        video: info.video ? {
          codec: info.video.codec,
          width: info.video.width,
          height: info.video.height,
          fps: info.video.fps,
          pixFmt: info.video.pixFmt,
          frames: info.video.frames,
          colorSpace: info.video.colorSpace,
        } : null,
        audio: info.audio ? {
          codec: info.audio.codec,
          sampleRate: info.audio.sampleRate,
          channels: info.audio.channels,
        } : null,
      });
    } catch (error) {
      return errorResult(`Probe error: ${error.message}`);
    }
  }
);

// ── Tool 4: render_video ────────────────────────────────────────────
server.registerTool(
  'render_video',
  {
    title: 'Render Video (Parallel Workers)',
    description: 'Render a video from code by running a frame-generating worker script across parallel worker threads, encoding one MP4 segment per worker, and joining segments with stream copy. Call get_worker_template first to author a worker, or pass its starterPath/templatePath directly. Supports delivery profiles (yt-short, yt-ambient, etc.), quality tuning, and parallel GPU encoding (use_gpu). Note: this tool defaults to 30 fps; the CLI defaults to 60.',
    inputSchema: {
      worker_script: z.string().describe('Absolute path to the worker .js file.'),
      output_path: z.string().describe('Output video file path. Overwritten if it exists.'),
      profile: z.enum(PROFILE_NAMES).optional().describe(`Optional delivery profile (${PROFILE_NAMES.join(', ')}). Explicit width/height/fps/crf override it.`),
      width: z.number().int().min(1).max(7680).optional().describe('Frame width in pixels (even). Default 1920.'),
      height: z.number().int().min(1).max(4320).optional().describe('Frame height in pixels (even). Default 1080.'),
      fps: z.number().min(1).max(240).optional().describe('Framerate (1-240). Default 30.'),
      duration: z.number().positive().describe('Video duration in seconds. Required.'),
      workers: z.number().int().min(1).optional().describe('Exact worker thread count. Omit to auto-detect.'),
      seed: z.number().int().default(42).describe('RNG seed for deterministic output. Default 42.'),
      title: z.string().default('Render').describe('Title shown in the dashboard.'),
      codec: z.string().optional().describe('Explicit encoder override (e.g. libx264, h264_nvenc).'),
      use_gpu: z.boolean().default(false).describe('Use detected GPU encoder for parallel segments. Default false (CPU libx264 for deterministic output).'),
      crf: z.number().int().min(0).max(51).optional().describe('CPU quality 0-51 (lower is better).'),
      cq: z.number().int().min(0).max(51).optional().describe('GPU quality 0-51 (lower is better).'),
      encoder_preset: z.string().optional().describe('Encoder speed preset (e.g. fast, medium, p4, p5).'),
      dashboard: z.boolean().default(true).describe('Serve live HTML dashboard and write preview JSON. Default true.'),
      auto_open: z.boolean().default(true).describe('Auto-open dashboard in browser. Default true; set false for headless use.'),
      max_workers: z.number().int().min(1).optional().describe('Cap for auto-detected worker count. Default 8.'),
      dashboard_port: z.number().int().min(1).max(65535).optional().describe('Dashboard starting port. Default 8080.'),
      linger_ms: z.number().int().min(0).optional().describe('Dashboard linger ms after completion. Default 30000; 0 stops immediately.'),
    },
    outputSchema: {
      outputPath: z.string(),
      totalFrames: z.number().int(),
      elapsedSeconds: z.number(),
      avgFps: z.number(),
      codec: z.string(),
      workers: z.number().int(),
    },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  async ({
    worker_script, output_path, profile, width, height, fps, duration, workers,
    seed, title, codec, use_gpu, crf, cq, encoder_preset, dashboard, auto_open,
    max_workers, dashboard_port, linger_ms,
  }, extra) => {
    let progressTimer = null;
    try {
      const prof = profile ? getProfile(profile) : null;
      const finalWidth = width ?? prof?.width ?? 1920;
      const finalHeight = height ?? prof?.height ?? 1080;
      const finalFps = fps ?? prof?.fps ?? 30;
      validateResolution(finalWidth, finalHeight);

      const resolvedWorker = path.resolve(worker_script);
      const resolvedOutput = path.resolve(output_path);

      if (!fs.existsSync(resolvedWorker)) {
        return errorResult(`Error: Worker script not found: ${resolvedWorker}. Call get_worker_template for the contract and a bundled reference worker path.`);
      }

      const progressToken = extra?._meta?.progressToken;
      const sendProgress = (progress, message) => {
        if (progressToken === undefined || !extra?.sendNotification) return Promise.resolve();
        return extra.sendNotification({
          method: 'notifications/progress',
          params: { progressToken, progress, total: 100, message },
        }).catch(() => {});
      };

      if (progressToken !== undefined) {
        await sendProgress(0, 'initializing: render starting');
        const previewDir = path.join(path.dirname(resolvedOutput), 'preview');
        progressTimer = setInterval(() => {
          const snap = readRenderProgress(previewDir);
          if (snap) void sendProgress(snap.pct, snap.message);
        }, 2000);
        if (typeof progressTimer.unref === 'function') progressTimer.unref();
      }

      const result = await renderParallel({
        workerScript: resolvedWorker,
        outputPath: resolvedOutput,
        width: finalWidth,
        height: finalHeight,
        fps: finalFps,
        duration,
        workerCount: workers,
        maxWorkers: max_workers,
        seed,
        title,
        codec,
        useGpu: use_gpu,
        crf: crf ?? prof?.crf,
        cq: cq ?? prof?.cq,
        encoderPreset: encoder_preset,
        dashboard,
        autoOpen: auto_open,
        dashboardPort: dashboard_port,
        dashboardLingerMs: linger_ms,
        quiet: true,
        signal: extra?.signal,
      });

      if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
      const elapsedSeconds = result.elapsed;
      const avgFps = elapsedSeconds > 0 ? result.totalFrames / elapsedSeconds : 0;
      await sendProgress(100, `complete: ${result.totalFrames} frames in ${elapsedSeconds.toFixed(1)}s`);

      const text = [
        `Render Complete:`,
        `  Output:       ${result.outputPath}`,
        `  Total frames: ${result.totalFrames.toLocaleString()}`,
        `  Encoder:      ${result.codec} (${result.workers} workers)`,
        `  Render time:  ${elapsedSeconds.toFixed(1)}s`,
        `  Average FPS:  ${avgFps.toFixed(1)}`,
      ].join('\n');

      return okResult(text, {
        outputPath: path.resolve(result.outputPath),
        totalFrames: result.totalFrames,
        elapsedSeconds,
        avgFps,
        codec: result.codec,
        workers: result.workers,
      });
    } catch (error) {
      if (error && error.name === 'AbortError') {
        return errorResult('Render cancelled: the client aborted the request. All workers were stopped and temp files removed.');
      }
      return errorResult(`Render error: ${error.message}`);
    } finally {
      if (progressTimer) clearInterval(progressTimer);
    }
  }
);

// ── Tool 5: process_video ───────────────────────────────────────────
server.registerTool(
  'process_video',
  {
    title: 'Process Video (Parallel Filters / Timelapse / Optical Flow)',
    description: 'Process an existing video in parallel across multiple ffmpeg workers with optional pre-scaling/crop, speed or target-duration timelapse, optical-flow minterpolate (with seam-free overlap trimming), .cube LUTs, color presets, GPU encoding, and live progress. Ideal for turning source clips into 60s vertical Shorts or smooth timelapses.',
    inputSchema: {
      input_path: z.string().describe('Source video path.'),
      output_path: z.string().describe('Output MP4 path. Overwritten if it exists.'),
      profile: z.enum(PROFILE_NAMES).optional().describe(`Delivery profile (${PROFILE_NAMES.join(', ')}).`),
      start: z.number().min(0).default(0).describe('Source start time in seconds. Default 0.'),
      duration: z.number().positive().optional().describe('Source duration in seconds to read.'),
      target_duration: z.number().positive().optional().describe('Stretch/compress output to this exact duration in seconds (auto-computes speed).'),
      speed: z.number().positive().optional().describe('Playback speed multiplier (0.5 = 2x slower, 2 = 2x faster).'),
      width: z.number().int().min(2).max(7680).optional().describe('Target width (even).'),
      height: z.number().int().min(2).max(4320).optional().describe('Target height (even).'),
      fit: z.enum(['cover', 'contain', 'stretch']).default('cover').describe('Resize fit mode. Default cover.'),
      fps: z.number().min(1).max(240).optional().describe('Target fps.'),
      interpolate: z.enum(['none', 'mci', 'blend']).default('none').describe('Frame interpolation: none, mci (optical flow), or blend (fast).'),
      preset: z.enum(PRESET_NAMES).optional().describe('Optional color grade preset.'),
      lut_path: z.string().optional().describe('Optional .cube LUT file path.'),
      pre_filter: z.string().optional().describe('Optional ffmpeg filter applied before scaling/interpolation.'),
      filter: z.string().optional().describe('Optional ffmpeg filter applied after interpolation.'),
      codec: z.string().default('auto').describe('Encoder name or "auto" (uses GPU when available).'),
      use_gpu: z.boolean().default(true).describe('Allow GPU encoding when codec is auto. Default true.'),
      crf: z.number().int().min(0).max(51).optional(),
      cq: z.number().int().min(0).max(51).optional(),
      workers: z.number().int().min(1).optional().describe('Parallel chunk worker count.'),
      keep_audio: z.boolean().optional().describe('Keep source audio when speed is unchanged.'),
      dashboard: z.boolean().default(false).describe('Serve live dashboard. Default false for MCP.'),
      auto_open: z.boolean().default(false).describe('Auto-open browser dashboard. Default false for MCP.'),
    },
    outputSchema: {
      outputPath: z.string(),
      elapsedSeconds: z.number(),
      workers: z.number().int(),
      codec: z.string(),
      width: z.number().int(),
      height: z.number().int(),
      fps: z.number(),
      duration: z.number(),
    },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  async (params, extra) => {
    let progressTimer = null;
    try {
      const gate = ffmpegGate();
      if (gate) return gate;

      const prof = params.profile ? getProfile(params.profile) : null;
      const resolvedInput = path.resolve(params.input_path);
      const resolvedOutput = path.resolve(params.output_path);
      if (!fs.existsSync(resolvedInput)) return errorResult(`Error: Input file not found: ${resolvedInput}`);

      const progressToken = extra?._meta?.progressToken;
      const sendProgress = (progress, message) => {
        if (progressToken === undefined || !extra?.sendNotification) return Promise.resolve();
        return extra.sendNotification({
          method: 'notifications/progress',
          params: { progressToken, progress, total: 100, message },
        }).catch(() => {});
      };

      const enableDash = params.dashboard || progressToken !== undefined;
      if (progressToken !== undefined) {
        await sendProgress(0, 'starting parallel video processing');
        const previewDir = path.join(path.dirname(resolvedOutput), 'preview');
        progressTimer = setInterval(() => {
          const snap = readRenderProgress(previewDir);
          if (snap) void sendProgress(snap.pct, snap.message);
        }, 2000);
        if (typeof progressTimer.unref === 'function') progressTimer.unref();
      }

      const res = await processVideo({
        inputPath: resolvedInput,
        outputPath: resolvedOutput,
        start: params.start,
        duration: params.duration,
        targetDuration: params.target_duration,
        speed: params.speed,
        width: params.width ?? prof?.width,
        height: params.height ?? prof?.height,
        fit: params.fit,
        fps: params.fps ?? prof?.fps,
        interpolate: params.interpolate === 'none' ? false : params.interpolate,
        preset: params.preset,
        lutPath: params.lut_path ? path.resolve(params.lut_path) : undefined,
        preFilter: params.pre_filter,
        filter: params.filter,
        codec: params.codec,
        useGpu: params.use_gpu,
        crf: params.crf ?? prof?.crf ?? 18,
        cq: params.cq ?? params.crf ?? prof?.cq ?? 18,
        workers: params.workers,
        keepAudio: params.keep_audio,
        dashboard: enableDash,
        autoOpen: params.auto_open,
        dashboardLingerMs: 0,
        quiet: true,
        signal: extra?.signal,
      });

      if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
      await sendProgress(100, `complete in ${res.elapsed.toFixed(1)}s`);

      const text = [
        `Video Processing Complete:`,
        `  Output:   ${res.outputPath}`,
        `  Format:   ${res.width}x${res.height} @ ${res.fps}fps (${res.duration.toFixed(1)}s)`,
        `  Encoder:  ${res.codec} (${res.workers} workers)`,
        `  Elapsed:  ${res.elapsed.toFixed(1)}s`,
      ].join('\n');

      return okResult(text, {
        outputPath: res.outputPath,
        elapsedSeconds: res.elapsed,
        workers: res.workers,
        codec: res.codec,
        width: res.width,
        height: res.height,
        fps: res.fps,
        duration: res.duration,
      });
    } catch (error) {
      return errorResult(`Process error: ${error.message}`);
    } finally {
      if (progressTimer) clearInterval(progressTimer);
    }
  }
);

// ── Tool 6: render_sequence ─────────────────────────────────────────
server.registerTool(
  'render_sequence',
  {
    title: 'Render Image Sequence to MP4',
    description: 'Turn a directory or ordered list of images into an MP4 with BT.709 color accuracy, optional .cube LUT, color preset, per-frame captions, and optional target filesize CRF search.',
    inputSchema: {
      input_dir: z.string().optional().describe('Directory of images (natural-sorted). Provide input_dir or files.'),
      files: z.array(z.string()).optional().describe('Explicit ordered list of image file paths.'),
      output_path: z.string().describe('Output MP4 path.'),
      profile: z.enum(PROFILE_NAMES).optional(),
      fps: z.number().min(1).max(240).optional().describe('Framerate. Default 30.'),
      width: z.number().int().min(2).max(7680).optional(),
      height: z.number().int().min(2).max(4320).optional(),
      fit: z.enum(['cover', 'contain', 'stretch']).default('contain'),
      preset: z.enum(PRESET_NAMES).optional(),
      lut_path: z.string().optional(),
      labels: z.array(z.string()).optional().describe('Optional per-frame text labels stamped onto each frame.'),
      font_file: z.string().optional().describe('TTF/OTF font path for labels (auto-detected if omitted).'),
      codec: z.string().default('auto'),
      crf: z.number().int().min(0).max(51).optional(),
      max_mb: z.number().positive().optional().describe('Optional target maximum file size in MB (auto-tunes CRF).'),
      min_mb: z.number().min(0).optional().describe('Optional target minimum file size in MB when max_mb is set.'),
    },
    outputSchema: {
      outputPath: z.string(),
      frames: z.number().int(),
      fps: z.number(),
      duration: z.number(),
      bytes: z.number(),
      crf: z.number(),
      codec: z.string(),
      faststart: z.boolean(),
    },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  async (params) => {
    try {
      const gate = ffmpegGate();
      if (gate) return gate;
      const prof = params.profile ? getProfile(params.profile) : null;
      const targetBytes = params.max_mb
        ? { min: (params.min_mb || 0) * 1024 * 1024, max: params.max_mb * 1024 * 1024 }
        : undefined;

      const res = await renderSequence({
        inputDir: params.input_dir ? path.resolve(params.input_dir) : undefined,
        files: params.files ? params.files.map((f) => path.resolve(f)) : undefined,
        outputPath: path.resolve(params.output_path),
        fps: params.fps ?? prof?.fps ?? 30,
        width: params.width ?? prof?.width,
        height: params.height ?? prof?.height,
        fit: params.fit,
        preset: params.preset,
        lutPath: params.lut_path ? path.resolve(params.lut_path) : undefined,
        labels: params.labels,
        fontFile: params.font_file ? path.resolve(params.font_file) : undefined,
        codec: params.codec,
        crf: params.crf ?? prof?.crf ?? 20,
        cq: params.crf ?? prof?.cq ?? 20,
        targetBytes,
      });

      const text = [
        `Image Sequence Complete:`,
        `  Output:   ${res.outputPath}`,
        `  Frames:   ${res.frames} @ ${res.fps}fps (${res.duration.toFixed(1)}s)`,
        `  Size:     ${(res.bytes / 1048576).toFixed(2)} MB (${res.codec}, crf/cq ${res.crf})`,
      ].join('\n');

      return okResult(text, {
        outputPath: res.outputPath,
        frames: res.frames,
        fps: res.fps,
        duration: res.duration,
        bytes: res.bytes,
        crf: res.crf,
        codec: res.codec,
        faststart: res.faststart,
      });
    } catch (error) {
      return errorResult(`Sequence error: ${error.message}`);
    }
  }
);

// ── Tool 7: build_loop ──────────────────────────────────────────────
server.registerTool(
  'build_loop',
  {
    title: 'Build Seamless Long-Form Loop',
    description: 'Turn a video clip into a seamless long-form looped video (e.g. 1-hour or 8-hour ambient/sleep video). Crossfades the loop boundary once, then expands to target_duration via instant stream-copy concat.',
    inputSchema: {
      input_path: z.string().describe('Source video path.'),
      output_path: z.string().describe('Output MP4 path.'),
      target_duration: z.number().positive().describe('Target length in seconds (e.g. 3600 for 1h, 28800 for 8h).'),
      crossfade: z.number().min(0).default(2).describe('Crossfade duration at the loop seam in seconds. Default 2.'),
      transition: z.string().default('fade').describe('ffmpeg xfade transition name. Default fade.'),
      codec: z.string().default('auto').describe('Encoder for the single loop master ("auto" uses GPU if available).'),
      crf: z.number().int().min(0).max(51).default(19),
      keep_audio: z.boolean().default(true),
    },
    outputSchema: {
      outputPath: z.string(),
      elapsedSeconds: z.number(),
      targetDuration: z.number(),
      actualDuration: z.number(),
      loopCount: z.number().int(),
      crossfade: z.number(),
      codec: z.string(),
    },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  async (params, extra) => {
    try {
      const gate = ffmpegGate();
      if (gate) return gate;
      const resolvedInput = path.resolve(params.input_path);
      if (!fs.existsSync(resolvedInput)) return errorResult(`Error: Input file not found: ${resolvedInput}`);

      const res = await buildLoop({
        inputPath: resolvedInput,
        outputPath: path.resolve(params.output_path),
        targetDuration: params.target_duration,
        crossfade: params.crossfade,
        transition: params.transition,
        codec: params.codec,
        crf: params.crf,
        cq: params.crf,
        keepAudio: params.keep_audio,
        signal: extra?.signal,
      });

      const text = [
        `Seamless Loop Complete:`,
        `  Output:   ${res.outputPath}`,
        `  Duration: ${res.actualDuration.toFixed(1)}s (${res.loopCount}x seamless repeats, ${res.crossfade.toFixed(1)}s crossfade)`,
        `  Encoder:  ${res.codec} (${res.elapsed.toFixed(1)}s)`,
      ].join('\n');

      return okResult(text, {
        outputPath: res.outputPath,
        elapsedSeconds: res.elapsed,
        targetDuration: res.targetDuration,
        actualDuration: res.actualDuration,
        loopCount: res.loopCount,
        crossfade: res.crossfade,
        codec: res.codec,
      });
    } catch (error) {
      return errorResult(`Loop error: ${error.message}`);
    }
  }
);

// ── Tool 8: get_worker_template ─────────────────────────────────────
const WORKER_DATA_FIELDS = {
  width: 'Frame width in pixels',
  height: 'Frame height in pixels',
  fps: 'Framerate in frames per second',
  seed: 'RNG seed; derive all randomness from it for deterministic output',
  startFrame: 'First frame index this worker must render (inclusive)',
  endFrame: 'Frame index to stop before (exclusive); render exactly [startFrame, endFrame)',
  segmentPath: 'Absolute path of the MP4 segment file this worker MUST write its frames to',
  workerId: 'Zero-based index of this worker; include it in every message posted to the parent',
  totalFrames: 'Total frame count across all workers (for global effects like progress bars)',
  duration: 'Total video duration in seconds',
};

const WORKER_MESSAGES = [
  {
    type: 'progress',
    fields: { workerId: 'number', pct: 'string|number, 0-100 within this worker\'s range', fps: 'string|number, current encode speed', frame: 'number, frames completed by this worker', eta: 'string|number, estimated seconds remaining' },
    when: 'Post periodically while rendering (roughly every 1% of this worker\'s frames)',
  },
  {
    type: 'done',
    fields: { workerId: 'number' },
    when: 'Post exactly once after the segment file at segmentPath is fully written and the encoder has exited cleanly',
  },
  {
    type: 'error',
    fields: { workerId: 'number', error: 'string, failure description' },
    when: 'Post on any failure instead of done; never post done after error',
  },
  {
    type: 'fast-forward-start',
    fields: { workerId: 'number', frames: 'number, frames of state being replayed' },
    when: 'Optional: post before replaying simulation state to reach startFrame, so the dashboard shows a fast-forward phase',
  },
];

server.registerTool(
  'get_worker_template',
  {
    title: 'Get Worker Script Template',
    description: 'Get the worker script contract required by render_video, plus the full source of the bundled starter worker (only renderFrame() needs editing) and the larger reference worker. Read-only.',
    inputSchema: {},
    outputSchema: {
      workerData: z.record(z.string(), z.string()),
      messages: z.array(z.object({
        type: z.string(),
        fields: z.record(z.string(), z.string()),
        when: z.string(),
      })),
      starterPath: z.string(),
      starterSource: z.string(),
      templatePath: z.string(),
      templateSource: z.string(),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async () => {
    try {
      const templatePath = require.resolve('../examples/basic-worker.js');
      const templateSource = fs.readFileSync(templatePath, 'utf-8');
      const starterPath = require.resolve('../examples/starter-worker.js');
      const starterSource = fs.readFileSync(starterPath, 'utf-8');

      const contractLines = [
        'render_video worker contract',
        '',
        'Copy starter-worker.js below to a new .js file, replace renderFrame(frameNum, buffer), and pass that file as render_video worker_script.',
        '',
        'workerData fields injected by the renderer:',
        ...Object.entries(WORKER_DATA_FIELDS).map(([k, v]) => `  ${k}: ${v}`),
        '',
        'Messages the worker posts via parentPort.postMessage:',
        ...WORKER_MESSAGES.map(m => `  { type: '${m.type}', ${Object.keys(m.fields).join(', ')} } - ${m.when}`),
        '',
        `Starter worker: ${starterPath}`,
        `Reference worker: ${templatePath}`,
        '',
        '--- starter-worker.js source ---',
        starterSource,
        '',
        '--- basic-worker.js source ---',
        templateSource,
      ];

      return okResult(contractLines.join('\n'), {
        workerData: WORKER_DATA_FIELDS,
        messages: WORKER_MESSAGES,
        starterPath,
        starterSource,
        templatePath,
        templateSource,
      });
    } catch (error) {
      return errorResult(`Error reading worker template: ${error.message}`);
    }
  }
);

// ── Tool 9: color_grade ─────────────────────────────────────────────
server.registerTool(
  'color_grade',
  {
    title: 'Color Grade Video',
    description: `Apply a color grade preset (${PRESET_NAMES.join(', ')}), a .cube LUT (1D or 3D), or a custom ffmpeg -vf filter string to a video file. Tags output BT.709. Audio is stripped unless keep_audio is true.`,
    inputSchema: {
      input_path: z.string().describe('Input video file path.'),
      output_path: z.string().describe('Output video file path.'),
      preset: z.enum(PRESET_NAMES).optional().describe('Built-in color grade preset.'),
      lut_path: z.string().optional().describe('Optional path to a .cube LUT file (1D or 3D).'),
      filter: z.string().optional().describe('Custom ffmpeg -vf filter string.'),
      codec: z.string().default('libx264').describe('Video encoder for output. Default libx264.'),
      crf: z.number().int().min(0).max(51).optional().describe('CRF/CQ quality 0-51. Default 18.'),
      keep_audio: z.boolean().default(false).describe('Stream-copy input audio track instead of stripping it.'),
    },
    outputSchema: {
      inputPath: z.string(),
      outputPath: z.string(),
      preset: z.string().nullable(),
      lutPath: z.string().nullable(),
      filter: z.string().nullable(),
      codec: z.string(),
      crf: z.number().int(),
      audioKept: z.boolean(),
    },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  async ({ input_path, output_path, preset, lut_path, filter, codec, crf, keep_audio }) => {
    try {
      const gate = ffmpegGate();
      if (gate) return gate;

      if (!preset && !filter && !lut_path) {
        return errorResult(`Error: Provide a preset (${PRESET_NAMES.join(', ')}), lut_path, or a custom filter string.`);
      }

      const resolvedInput = path.resolve(input_path);
      const resolvedOutput = path.resolve(output_path);
      const resolvedLut = lut_path ? path.resolve(lut_path) : null;

      if (!fs.existsSync(resolvedInput)) {
        return errorResult(`Error: Input file not found: ${resolvedInput}`);
      }

      await colorGrade({
        inputPath: resolvedInput,
        outputPath: resolvedOutput,
        preset,
        lutPath: resolvedLut || undefined,
        filter,
        codec,
        crf,
        cq: crf,
        keepAudio: keep_audio,
      });

      const appliedCrf = crf ?? 18;
      const text = [
        `Color Grade Complete:`,
        `  Input:  ${resolvedInput}`,
        `  Output: ${resolvedOutput}`,
        `  ${filter ? `Filter: ${filter}` : (preset ? `Preset: ${preset}` : `LUT: ${resolvedLut}`)}`,
        `  Codec:  ${codec} (crf ${appliedCrf})`,
        `  Audio:  ${keep_audio ? 'kept (stream copy)' : 'stripped'}`,
      ].join('\n');

      return okResult(text, {
        inputPath: resolvedInput,
        outputPath: resolvedOutput,
        preset: filter ? null : (preset ?? null),
        lutPath: resolvedLut,
        filter: filter ?? null,
        codec,
        crf: appliedCrf,
        audioKept: keep_audio,
      });
    } catch (error) {
      return errorResult(`Color grade error: ${error.message}`);
    }
  }
);

// ── Tool 10: merge_audio ────────────────────────────────────────────
server.registerTool(
  'merge_audio',
  {
    title: 'Merge Audio into Video',
    description: 'Combine a video file and an audio file. Video is stream-copied (no re-encode); audio encodes to AAC. Supports looping short audio, YouTube loudness targets (shorts -14 LUFS, ambient -22 LUFS, sleep -24 LUFS), 2-pass linear loudnorm, and fade-in/out.',
    inputSchema: {
      video_path: z.string().describe('Input video file path.'),
      audio_path: z.string().describe('Input audio file path.'),
      output_path: z.string().describe('Output file path.'),
      bitrate: z.number().int().min(8).max(1024).default(320).describe('Audio bitrate in kbps. Default 320.'),
      loop: z.boolean().default(true).describe('Loop audio if shorter than video. Default true.'),
      normalize: z.boolean().default(false).describe('Apply loudness normalization. Default false.'),
      loudness_target: z.union([z.enum(['shorts', 'ambient', 'youtube', 'sleep']), z.number()]).default('ambient').describe('Target LUFS preset or number.'),
      two_pass: z.boolean().default(false).describe('Use two-pass linear loudnorm (prevents pumping on ambient audio).'),
      fade_in: z.number().min(0).default(0).describe('Fade-in duration in seconds.'),
      fade_out: z.number().min(0).default(0).describe('Fade-out duration in seconds.'),
    },
    outputSchema: {
      videoPath: z.string(),
      audioPath: z.string(),
      outputPath: z.string(),
      bitrateKbps: z.number().int(),
      looped: z.boolean(),
      normalized: z.boolean(),
    },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  async ({ video_path, audio_path, output_path, bitrate, loop, normalize, loudness_target, two_pass, fade_in, fade_out }) => {
    try {
      const gate = ffmpegGate();
      if (gate) return gate;

      const resolvedVideo = path.resolve(video_path);
      const resolvedAudio = path.resolve(audio_path);
      const resolvedOutput = path.resolve(output_path);

      if (!fs.existsSync(resolvedVideo)) return errorResult(`Error: Video file not found: ${resolvedVideo}`);
      if (!fs.existsSync(resolvedAudio)) return errorResult(`Error: Audio file not found: ${resolvedAudio}`);

      await mergeAudio({
        videoPath: resolvedVideo,
        audioPath: resolvedAudio,
        outputPath: resolvedOutput,
        bitrate,
        loop,
        normalize,
        loudnessTarget: loudness_target,
        twoPass: two_pass,
        fadeIn: fade_in,
        fadeOut: fade_out,
      });

      const text = [
        `Audio Merge Complete:`,
        `  Video:     ${resolvedVideo}`,
        `  Audio:     ${resolvedAudio}`,
        `  Output:    ${resolvedOutput}`,
        `  Bitrate:   ${bitrate}kbps`,
        `  Loop:      ${loop}`,
        `  Normalize: ${normalize}${normalize ? ` (${loudness_target}${two_pass ? ', 2-pass' : ''})` : ''}`,
      ].join('\n');

      return okResult(text, {
        videoPath: resolvedVideo,
        audioPath: resolvedAudio,
        outputPath: resolvedOutput,
        bitrateKbps: bitrate,
        looped: loop,
        normalized: normalize,
      });
    } catch (error) {
      return errorResult(`Audio merge error: ${error.message}`);
    }
  }
);

// ── Tool 11: mix_audio ──────────────────────────────────────────────
server.registerTool(
  'mix_audio',
  {
    title: 'Mix Multi-Layer Ambient Audio',
    description: 'Mix continuous audio layers (main bed + background atmosphere) and sparse timed one-shot accents with amix normalize=0 (no auto-crushing), alimiter peak protection, and YouTube loudness targets. Optionally muxes straight onto a video without re-encoding video.',
    inputSchema: {
      output_path: z.string().describe('Output audio (.mp3/.wav/.m4a) or MP4 path (when video_path is provided).'),
      video_path: z.string().optional().describe('Optional video to mux onto with stream-copied video.'),
      duration: z.number().positive().optional().describe('Target duration in seconds (auto-probed from video_path if omitted).'),
      layers: z.array(z.object({
        path: z.string(),
        volume: z.number().min(0).max(5).default(1.0),
        loop: z.boolean().default(true),
        fade_in: z.number().min(0).default(0),
        fade_out: z.number().min(0).default(0),
      })).min(1).describe('Continuous bed layers (e.g. main 1.0, background 0.45).'),
      accents: z.array(z.object({
        path: z.string(),
        at: z.number().min(0).describe('Timestamp in seconds where this accent starts.'),
        volume: z.number().min(0).max(5).default(0.16),
        fade_in: z.number().min(0).default(0.3),
        fade_out: z.number().min(0).default(0.5),
      })).default([]).describe('Optional sparse one-shot accents.'),
      normalize: z.boolean().default(true),
      loudness_target: z.union([z.enum(['shorts', 'ambient', 'youtube', 'sleep']), z.number()]).default('ambient'),
      fade_in: z.number().min(0).default(0),
      fade_out: z.number().min(0).default(0),
      bitrate: z.number().int().min(64).max(1024).default(320),
    },
    outputSchema: {
      outputPath: z.string(),
      duration: z.number(),
      layersCount: z.number().int(),
      accentsCount: z.number().int(),
      muxedVideo: z.boolean(),
    },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  async (params) => {
    try {
      const gate = ffmpegGate();
      if (gate) return gate;

      const res = await mixAudio({
        outputPath: path.resolve(params.output_path),
        videoPath: params.video_path ? path.resolve(params.video_path) : undefined,
        duration: params.duration,
        layers: params.layers.map((l) => ({
          path: path.resolve(l.path),
          volume: l.volume,
          loop: l.loop,
          fadeIn: l.fade_in,
          fadeOut: l.fade_out,
        })),
        accents: params.accents.map((a) => ({
          path: path.resolve(a.path),
          at: a.at,
          volume: a.volume,
          fadeIn: a.fade_in,
          fadeOut: a.fade_out,
        })),
        normalize: params.normalize,
        loudnessTarget: params.loudness_target,
        fadeIn: params.fade_in,
        fadeOut: params.fade_out,
        bitrate: params.bitrate,
      });

      const text = [
        `Audio Mix Complete:`,
        `  Output:   ${res.outputPath}`,
        `  Duration: ${res.duration.toFixed(1)}s`,
        `  Layers:   ${res.layersCount} | Accents: ${res.accentsCount}`,
        `  Video:    ${res.muxedVideo ? 'muxed (stream copy)' : 'audio-only'}`,
      ].join('\n');

      return okResult(text, {
        outputPath: res.outputPath,
        duration: res.duration,
        layersCount: res.layersCount,
        accentsCount: res.accentsCount,
        muxedVideo: res.muxedVideo,
      });
    } catch (error) {
      return errorResult(`Audio mix error: ${error.message}`);
    }
  }
);

// ── Tool 12: concat_videos ──────────────────────────────────────────
server.registerTool(
  'concat_videos',
  {
    title: 'Concatenate Videos',
    description: 'Join multiple video files into one with stream copy (no re-encode). Validates codec, resolution, framerate, and pixel format with ffprobe by default.',
    inputSchema: {
      input_files: z.array(z.string()).min(1).describe('Video file paths to concatenate, in playback order.'),
      output_path: z.string().describe('Output file path.'),
      validate: z.boolean().default(true).describe('Probe every input with ffprobe before concatenating. Default true.'),
    },
    outputSchema: {
      segments: z.array(z.string()),
      outputPath: z.string(),
      validated: z.boolean(),
    },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  async ({ input_files, output_path, validate }) => {
    try {
      const gate = ffmpegGate();
      if (gate) return gate;

      const resolvedFiles = input_files.map(f => path.resolve(f));
      const resolvedOutput = path.resolve(output_path);

      for (const f of resolvedFiles) {
        if (!fs.existsSync(f)) return errorResult(`Error: File not found: ${f}`);
      }

      await concatSegments(resolvedFiles, resolvedOutput, { validate });

      const text = [
        `Concatenation Complete:`,
        `  Segments:  ${resolvedFiles.length}`,
        `  Output:    ${resolvedOutput}`,
        `  Method:    stream copy (no re-encode)`,
        `  Validated: ${validate ? 'yes (ffprobe compatibility check)' : 'no (skipped by request)'}`,
      ].join('\n');

      return okResult(text, {
        segments: resolvedFiles,
        outputPath: resolvedOutput,
        validated: validate,
      });
    } catch (error) {
      return errorResult(`Concat error: ${error.message}`);
    }
  }
);

// ── Start server ────────────────────────────────────────────────────
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('ffmpeg-render-pro MCP server running on stdio');
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
