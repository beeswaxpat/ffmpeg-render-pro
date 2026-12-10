#!/usr/bin/env node
/**
 * ffmpeg-render-pro CLI
 *
 * Commands:
 *   process <video>       Parallel video resize, speed/timelapse, optical-flow, LUT/grade
 *   sequence <dir>        Image sequence to MP4 (optional .cube LUT, target file size)
 *   loop <video>          Seamless crossfaded long-form loop (1h, 8h, etc.)
 *   mix-audio             Multi-layer ambient audio mixer (bed + background + accents)
 *   grade <video>         Apply a color preset, .cube LUT, or custom filter
 *   merge-audio <v> <a>   Mux audio onto video with stream-copied video
 *   concat <a...>         Stream-copy join matching MP4 files
 *   probe <file>          Inspect streams, duration, fps, and faststart status
 *   profiles              List built-in delivery profiles (yt-short, yt-ambient, etc.)
 *   init [worker.js]      Write the starter frame-rendering worker
 *   render <worker.js>    Parallel procedural frame render
 *   benchmark             5s test render with the bundled worker
 *   info                  Show system config (workers, RAM, CPU, GPU sessions, ffmpeg)
 *   detect-gpu            Probe available hardware encoders and concurrent GPU sessions
 *   version               Print installed version
 */
const path = require('path');
const fs = require('fs');
const { detectGPU, checkFFmpeg } = require('../src/core/gpu-detect');
const { getConfig } = require('../src/core/config');
const { renderParallel } = require('../src/core/parallel-renderer');
const { processVideo } = require('../src/core/video-processor');
const { renderSequence } = require('../src/core/sequence-renderer');
const { buildLoop } = require('../src/core/loop-builder');
const { colorGrade, PRESETS: COLOR_PRESETS } = require('../src/core/color-grade');
const { mergeAudio } = require('../src/core/audio-merge');
const { mixAudio } = require('../src/core/audio-mixer');
const { concatSegments } = require('../src/core/concat');
const { probeMedia, isFaststart } = require('../src/core/probe');
const { PROFILES, getProfile, listProfiles } = require('../src/core/profiles');

const args = process.argv.slice(2);
const command = args[0];

/**
 * Parse CLI flags from args array.
 * Handles --key=value and --key value formats.
 */
function parseFlags(args) {
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      // Split on the FIRST '=' only so values may contain '=' (--title=A=B).
      const body = arg.slice(2);
      const eq = body.indexOf('=');
      const key = eq === -1 ? body : body.slice(0, eq);
      const val = eq === -1 ? undefined : body.slice(eq + 1);
      flags[key] = val !== undefined ? val : (args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : true);
    }
  }
  return flags;
}

/**
 * Collect all positional arguments (ignoring flags and their values).
 */
function parsePositionals(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      if (!arg.includes('=') && argv[i + 1] && !argv[i + 1].startsWith('--')) {
        i++;
      }
      continue;
    }
    out.push(arg);
  }
  return out;
}

/**
 * Collect repeated --name=value or --name value flags into an array.
 */
function parseRepeatedFlag(argv, name) {
  const values = [];
  const prefix = `--${name}=`;
  const exact = `--${name}`;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith(prefix)) {
      values.push(arg.slice(prefix.length));
    } else if (arg === exact && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      values.push(argv[++i]);
    }
  }
  return values;
}

function safeInt(value, defaultValue) {
  if (value === undefined || value === null || value === true) return defaultValue;
  const parsed = parseInt(value, 10);
  return isNaN(parsed) || parsed <= 0 ? defaultValue : parsed;
}

function safeNum(value, defaultValue) {
  if (value === undefined || value === null || value === true) return defaultValue;
  const parsed = parseFloat(value);
  return !Number.isFinite(parsed) || parsed <= 0 ? defaultValue : parsed;
}

function safeNonNegNum(value, defaultValue) {
  if (value === undefined || value === null || value === true) return defaultValue;
  const parsed = parseFloat(value);
  return !Number.isFinite(parsed) || parsed < 0 ? defaultValue : parsed;
}

function safeSeed(value, defaultValue) {
  if (value === undefined || value === null || value === true) return defaultValue;
  const parsed = parseInt(value, 10);
  return isNaN(parsed) ? defaultValue : parsed;
}

function safeStr(value, defaultValue) {
  return typeof value === 'string' && value.length > 0 ? value : defaultValue;
}

function getForceEncoder(flags) {
  if (flags.cpu === true || flags['cpu-only'] === true) return 'cpu';
  if (flags.gpu === true || flags['gpu-only'] === true) return 'gpu';
  return undefined;
}

const X264_PRESETS = [
  'ultrafast', 'superfast', 'veryfast', 'faster', 'fast',
  'medium', 'slow', 'slower', 'veryslow', 'placebo',
];

const NVENC_PRESETS = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'];

const DASHBOARD_FLAGS = ['no-dashboard', 'no-open', 'port', 'linger-ms'];
const QUALITY_FLAGS = ['crf', 'cq', 'encoder-preset', 'codec', 'gpu', 'cpu', 'profile'];
const ENCODER_MODE_FLAGS = ['cpu', 'cpu-only', 'gpu', 'gpu-only'];

const KNOWN_FLAGS = {
  'init': new Set(['force']),
  'detect-gpu': new Set(ENCODER_MODE_FLAGS),
  'info': new Set(ENCODER_MODE_FLAGS),
  'profiles': new Set(['json']),
  'probe': new Set(['json', 'count-frames']),
  'render': new Set(['width', 'height', 'fps', 'duration', 'output', 'workers',
    'max-workers', 'seed', 'title', ...DASHBOARD_FLAGS, ...QUALITY_FLAGS]),
  'benchmark': new Set(['width', 'height', 'fps', 'duration', 'output', 'workers',
    ...DASHBOARD_FLAGS, ...QUALITY_FLAGS]),
  'process': new Set(['output', 'start', 'duration', 'target-duration', 'speed',
    'width', 'height', 'fit', 'fps', 'interpolate', 'preset', 'lut', 'pre-filter', 'filter',
    'workers', 'max-workers', 'overlap', 'keep-audio', 'title',
    ...DASHBOARD_FLAGS, ...QUALITY_FLAGS]),
  'sequence': new Set(['output', 'fps', 'width', 'height', 'fit', 'preset', 'lut', 'filter',
    'min-mb', 'max-mb', 'keyframe-interval', ...QUALITY_FLAGS]),
  'loop': new Set(['output', 'duration', 'crossfade', 'transition', 'audio-bitrate', 'no-audio',
    ...QUALITY_FLAGS]),
  'grade': new Set(['output', 'preset', 'lut', 'filter', 'keep-audio', ...QUALITY_FLAGS]),
  'merge-audio': new Set(['output', 'bitrate', 'no-loop', 'normalize', 'loudness', 'two-pass',
    'fade-in', 'fade-out', 'pad-short']),
  'mix-audio': new Set(['output', 'video', 'duration', 'layer', 'accent', 'config',
    'loudness', 'no-normalize', 'limiter', 'fade-in', 'fade-out', 'bitrate', 'sample-rate']),
  'concat': new Set(['output', 'no-validate']),
};

const INT_FLAGS = ['width', 'height', 'fps', 'workers', 'max-workers', 'seed', 'port', 'linger-ms', 'crf', 'cq', 'bitrate', 'audio-bitrate', 'sample-rate', 'keyframe-interval'];
const NUM_FLAGS = ['duration', 'start', 'target-duration', 'speed', 'overlap', 'crossfade', 'fade-in', 'fade-out', 'min-mb', 'max-mb', 'limiter'];

function validateFlags(command, flags) {
  const warnings = [];
  const errors = [];
  const known = KNOWN_FLAGS[command];
  if (!known) return { warnings, errors };

  for (const key of Object.keys(flags)) {
    if (!known.has(key)) warnings.push(`Unknown flag --${key} (ignored)`);
  }

  for (const key of INT_FLAGS) {
    if (typeof flags[key] === 'string' && isNaN(parseInt(flags[key], 10))) {
      errors.push(`Invalid value for --${key}: "${flags[key]}" is not a number`);
    }
  }
  for (const key of NUM_FLAGS) {
    if (typeof flags[key] === 'string' && !Number.isFinite(parseFloat(flags[key]))) {
      errors.push(`Invalid value for --${key}: "${flags[key]}" is not a number`);
    }
  }

  for (const qFlag of ['crf', 'cq']) {
    if (flags[qFlag] !== undefined) {
      if (flags[qFlag] === true) {
        errors.push(`--${qFlag} requires a numeric value (0-51)`);
      } else {
        const val = parseInt(flags[qFlag], 10);
        if (!isNaN(val) && (val < 0 || val > 51)) {
          errors.push(`Invalid value for --${qFlag}: ${val} (must be 0-51)`);
        }
      }
    }
  }

  if (flags['encoder-preset'] !== undefined) {
    const preset = flags['encoder-preset'];
    const valid = [...X264_PRESETS, ...NVENC_PRESETS];
    if (preset === true || !valid.includes(preset)) {
      errors.push(
        `Invalid value for --encoder-preset: ${preset === true ? '(none)' : `"${preset}"`}` +
        ` (valid: ${X264_PRESETS.join(', ')})`,
      );
    }
  }

  if (flags.profile !== undefined) {
    if (flags.profile === true || !PROFILES[String(flags.profile).toLowerCase()]) {
      errors.push(`Invalid value for --profile: "${flags.profile}" (valid: ${Object.keys(PROFILES).join(', ')})`);
    }
  }

  return { warnings, errors };
}

function reportFlagIssues(command, flags) {
  const { warnings, errors } = validateFlags(command, flags);
  for (const w of warnings) console.error(`  Warning: ${w}`);
  for (const e of errors) console.error(`  Error: ${e}`);
  if (errors.length > 0) process.exit(1);
}

/**
 * Build workerData.codecArgs from --crf / --encoder-preset (CPU x264 path).
 * Returns null when neither flag is given so worker/renderParallel defaults apply.
 */
function buildCodecArgs(flags) {
  const hasCrf = flags.crf !== undefined && flags.crf !== true;
  const hasPreset = flags['encoder-preset'] !== undefined && flags['encoder-preset'] !== true;
  if (!hasCrf && !hasPreset) return null;
  const crf = hasCrf ? String(parseInt(flags.crf, 10)) : '20';
  const preset = hasPreset ? flags['encoder-preset'] : 'fast';
  return ['-c:v', 'libx264', '-preset', preset, '-crf', crf];
}

const VERSION_COMMANDS = new Set(['version', '--version', '-v']);
const STARTER_WORKER = path.join(__dirname, '..', 'examples', 'starter-worker.js');
const DEFAULT_INIT_NAME = 'my-worker.js';

function writeStarterWorker(target, { force = false } = {}) {
  const dest = path.resolve(target);
  if (fs.existsSync(dest) && !force) {
    throw new Error(`${dest} already exists. Pick another name or pass --force to overwrite it.`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(STARTER_WORKER, dest);
  return dest;
}

/**
 * Parse a CLI --layer spec: "path" or "path:volume" (handles Windows drive letters like C:\foo.wav:0.45).
 */
function parseLayerSpec(spec) {
  const match = String(spec).match(/^(.*):([0-9]+(?:\.[0-9]+)?)$/);
  if (match && match[1].length > 1) {
    return { path: path.resolve(match[1]), volume: parseFloat(match[2]), loop: true };
  }
  return { path: path.resolve(spec), volume: 1.0, loop: true };
}

/**
 * Parse a CLI --accent spec: "path:atSeconds" or "path:atSeconds:volume".
 */
function parseAccentSpec(spec) {
  const m2 = String(spec).match(/^(.*):([0-9]+(?:\.[0-9]+)?):([0-9]+(?:\.[0-9]+)?)$/);
  if (m2 && m2[1].length > 1) {
    return { path: path.resolve(m2[1]), at: parseFloat(m2[2]), volume: parseFloat(m2[3]), fadeIn: 0.3, fadeOut: 0.5 };
  }
  const m1 = String(spec).match(/^(.*):([0-9]+(?:\.[0-9]+)?)$/);
  if (m1 && m1[1].length > 1) {
    return { path: path.resolve(m1[1]), at: parseFloat(m1[2]), volume: 0.16, fadeIn: 0.3, fadeOut: 0.5 };
  }
  throw new Error(`Invalid --accent format "${spec}". Expected path:seconds or path:seconds:volume`);
}

async function main() {
  if (VERSION_COMMANDS.has(command)) {
    console.log(require('../package.json').version);
    return;
  }

  if (command === 'profiles') {
    const flags = parseFlags(args.slice(1));
    reportFlagIssues('profiles', flags);
    const items = listProfiles();
    if (flags.json === true) {
      console.log(JSON.stringify(items, null, 2));
      return;
    }
    console.log('\n  ffmpeg-render-pro - Delivery Profiles\n');
    for (const p of items) {
      console.log(`    ${p.name.padEnd(13)} ${p.width}x${p.height} @ ${p.fps}fps | crf/cq ${p.crf} | ${p.loudnessTarget} loudness`);
      console.log(`                  ${p.description}`);
    }
    console.log('');
    return;
  }

  if (command === 'init') {
    const flags = parseFlags(args.slice(1));
    reportFlagIssues('init', flags);
    const target = args[1] && !args[1].startsWith('--') ? args[1] : DEFAULT_INIT_NAME;
    const dest = writeStarterWorker(target, { force: flags.force === true });
    const shown = path.relative(process.cwd(), dest) || dest;
    console.log('');
    console.log(`  Wrote ${dest}`);
    console.log('');
    console.log('  Next:');
    console.log(`    1. Open ${shown} and edit renderFrame(). That is the only function you need.`);
    console.log(`    2. ffmpeg-render-pro render ${shown} --duration=5`);
    console.log('       (the live dashboard opens in your browser; output lands in output.mp4)');
    console.log('');
    const status = checkFFmpeg();
    if (!status.available) {
      console.log(`  Note: ${status.error}`);
      console.log('');
    }
    return;
  }

  if (command && command !== 'help') {
    const status = checkFFmpeg();
    if (!status.available) {
      console.error(`\n  Error: ${status.error}\n`);
      process.exit(1);
    }
  }

  switch (command) {
    case 'detect-gpu': {
      const flags = parseFlags(args.slice(1));
      reportFlagIssues('detect-gpu', flags);
      console.log('\n  ffmpeg-render-pro - GPU Detection\n');
      const forceEncoder = getForceEncoder(flags);
      const result = detectGPU({ force: true, verbose: true, forceEncoder });
      console.log('\n  Result:');
      console.log(`    H.264:        ${result.h264} (${result.label})`);
      console.log(`    HEVC:         ${result.hevc || 'not available'}`);
      console.log(`    GPU:          ${result.isGpu ? 'YES' : 'NO (CPU fallback)'}`);
      if (result.isGpu) console.log(`    GPU sessions: ${result.maxSessions} concurrent`);
      console.log(`    All:          ${result.all.map(e => e.name).join(', ')}`);
      console.log('');
      break;
    }

    case 'info': {
      const flags = parseFlags(args.slice(1));
      reportFlagIssues('info', flags);
      const forceEncoder = getForceEncoder(flags);
      const gpu = detectGPU({ forceEncoder });
      const config = getConfig({ gpuResult: gpu });
      const ffmpeg = checkFFmpeg();
      console.log('\n  ffmpeg-render-pro - System Info\n');
      console.log(`    Platform:     ${config.system.platform} (${config.system.arch})`);
      console.log(`    CPU cores:    ${config.system.cpuCores}`);
      console.log(`    RAM:          ${config.system.totalRamMB}MB total, ${config.system.freeRamMB}MB free`);
      console.log(`    ffmpeg:       ${ffmpeg.version || 'not found'}`);
      console.log(`    GPU encoder:  ${config.gpuLabel}`);
      if (config.isGpu) console.log(`    GPU sessions: ${config.gpuMaxSessions} concurrent`);
      console.log(`    Workers:      ${config.workers} (for ${config.tier}, ${config.threadsPerWorker} threads/worker on CPU)`);
      console.log(`    Seg codec:    ${config.segmentCodec} (use --gpu for ${config.finalCodec})`);
      console.log(`    Final codec:  ${config.finalCodec}`);
      if (forceEncoder) console.log(`    Force mode:   ${forceEncoder.toUpperCase()}`);
      console.log('');
      break;
    }

    case 'probe': {
      const flags = parseFlags(args.slice(1));
      reportFlagIssues('probe', flags);
      const pos = parsePositionals(args.slice(1));
      if (!pos[0]) {
        console.error('  Usage: ffmpeg-render-pro probe <file> [--json] [--count-frames]');
        process.exit(1);
      }
      const target = path.resolve(pos[0]);
      const info = await probeMedia(target, { countFrames: flags['count-frames'] === true });
      const faststart = path.extname(target).toLowerCase() === '.mp4' ? isFaststart(target) : null;
      if (flags.json === true) {
        console.log(JSON.stringify({ ...info, faststart }, null, 2));
        return;
      }
      console.log(`\n  ${target}`);
      console.log(`    Duration:  ${info.duration.toFixed(2)}s | Size: ${(info.size / 1048576).toFixed(2)} MB`);
      if (info.video) {
        console.log(`    Video:     ${info.video.codec} ${info.video.width}x${info.video.height} @ ${info.video.fps ? info.video.fps.toFixed(2) : '?'}fps (${info.video.pixFmt || '?'})`);
        if (info.video.colorSpace) console.log(`    Color:     ${info.video.colorSpace} (${info.video.colorRange || '?'})`);
      }
      if (info.audio) {
        console.log(`    Audio:     ${info.audio.codec} ${info.audio.channels}ch @ ${info.audio.sampleRate}Hz`);
      }
      if (faststart !== null) console.log(`    Faststart: ${faststart ? 'YES (moov before mdat)' : 'NO'}`);
      console.log('');
      break;
    }

    case 'process': {
      const flags = parseFlags(args.slice(1));
      reportFlagIssues('process', flags);
      const pos = parsePositionals(args.slice(1));
      if (!pos[0]) {
        console.error('  Usage: ffmpeg-render-pro process <input.mp4> --output=out.mp4 [options]');
        process.exit(1);
      }
      const prof = flags.profile ? getProfile(flags.profile) : null;
      const interp = flags.interpolate === true ? 'mci' : (flags.interpolate || false);
      const useGpu = flags.cpu === true ? false : true;

      await processVideo({
        inputPath: path.resolve(pos[0]),
        outputPath: path.resolve(safeStr(flags.output, 'processed.mp4')),
        start: flags.start !== undefined ? safeNonNegNum(flags.start, 0) : 0,
        duration: flags.duration !== undefined ? safeNum(flags.duration) : undefined,
        targetDuration: flags['target-duration'] !== undefined ? safeNum(flags['target-duration']) : undefined,
        speed: flags.speed !== undefined ? safeNum(flags.speed) : undefined,
        width: flags.width ? safeInt(flags.width) : prof?.width,
        height: flags.height ? safeInt(flags.height) : prof?.height,
        fit: safeStr(flags.fit, 'cover'),
        fps: flags.fps ? safeInt(flags.fps) : prof?.fps,
        interpolate: interp,
        preset: flags.preset && flags.preset !== true ? flags.preset : undefined,
        lutPath: flags.lut && flags.lut !== true ? path.resolve(flags.lut) : undefined,
        preFilter: flags['pre-filter'] && flags['pre-filter'] !== true ? flags['pre-filter'] : undefined,
        filter: flags.filter && flags.filter !== true ? flags.filter : undefined,
        codec: flags.codec && flags.codec !== true ? flags.codec : 'auto',
        useGpu,
        crf: flags.crf !== undefined ? parseInt(flags.crf, 10) : (prof?.crf ?? 18),
        cq: flags.cq !== undefined ? parseInt(flags.cq, 10) : (flags.crf !== undefined ? parseInt(flags.crf, 10) : (prof?.cq ?? 18)),
        encoderPreset: flags['encoder-preset'] && flags['encoder-preset'] !== true ? flags['encoder-preset'] : undefined,
        workers: flags.workers ? safeInt(flags.workers) : undefined,
        maxWorkers: flags['max-workers'] ? safeInt(flags['max-workers'], 8) : 8,
        overlapSeconds: flags.overlap !== undefined ? safeNonNegNum(flags.overlap) : undefined,
        keepAudio: flags['keep-audio'] === true ? true : undefined,
        title: flags.title && flags.title !== true ? flags.title : undefined,
        dashboard: flags['no-dashboard'] !== true,
        autoOpen: flags['no-open'] !== true && flags['no-dashboard'] !== true,
        dashboardPort: safeInt(flags.port, 8080),
        dashboardLingerMs: flags['linger-ms'] !== undefined ? safeSeed(flags['linger-ms'], 0) : 0,
      });
      break;
    }

    case 'sequence': {
      const flags = parseFlags(args.slice(1));
      reportFlagIssues('sequence', flags);
      const pos = parsePositionals(args.slice(1));
      if (!pos[0]) {
        console.error('  Usage: ffmpeg-render-pro sequence <frames-dir> --output=movie.mp4 [--fps=30] [--lut=curve.cube]');
        process.exit(1);
      }
      const prof = flags.profile ? getProfile(flags.profile) : null;
      const targetBytes = flags['max-mb']
        ? {
            min: (flags['min-mb'] ? safeNonNegNum(flags['min-mb'], 0) : 0) * 1024 * 1024,
            max: safeNum(flags['max-mb'], 10) * 1024 * 1024,
          }
        : undefined;

      const res = await renderSequence({
        inputDir: path.resolve(pos[0]),
        outputPath: path.resolve(safeStr(flags.output, 'sequence.mp4')),
        fps: flags.fps ? safeInt(flags.fps, 30) : (prof?.fps ?? 30),
        width: flags.width ? safeInt(flags.width) : prof?.width,
        height: flags.height ? safeInt(flags.height) : prof?.height,
        fit: safeStr(flags.fit, 'contain'),
        preset: flags.preset && flags.preset !== true ? flags.preset : undefined,
        lutPath: flags.lut && flags.lut !== true ? path.resolve(flags.lut) : undefined,
        filter: flags.filter && flags.filter !== true ? flags.filter : undefined,
        codec: flags.cpu === true ? 'libx264' : (flags.codec && flags.codec !== true ? flags.codec : 'auto'),
        crf: flags.crf !== undefined ? parseInt(flags.crf, 10) : (prof?.crf ?? 20),
        cq: flags.cq !== undefined ? parseInt(flags.cq, 10) : (prof?.cq ?? 20),
        encoderPreset: flags['encoder-preset'] && flags['encoder-preset'] !== true ? flags['encoder-preset'] : undefined,
        targetBytes,
        keyframeInterval: flags['keyframe-interval'] ? safeInt(flags['keyframe-interval']) : undefined,
      });
      console.log(`\n  Sequence complete: ${res.frames} frames @ ${res.fps}fps (${res.duration.toFixed(1)}s, ${(res.bytes / 1048576).toFixed(2)} MB, ${res.codec} crf/cq ${res.crf})`);
      console.log(`  Output: ${res.outputPath}\n`);
      break;
    }

    case 'loop': {
      const flags = parseFlags(args.slice(1));
      reportFlagIssues('loop', flags);
      const pos = parsePositionals(args.slice(1));
      if (!pos[0] || !flags.duration) {
        console.error('  Usage: ffmpeg-render-pro loop <input.mp4> --duration=3600 --output=1hr.mp4 [--crossfade=2]');
        process.exit(1);
      }
      const prof = flags.profile ? getProfile(flags.profile) : null;
      const res = await buildLoop({
        inputPath: path.resolve(pos[0]),
        outputPath: path.resolve(safeStr(flags.output, 'looped.mp4')),
        targetDuration: safeNum(flags.duration, 60),
        crossfade: flags.crossfade !== undefined ? safeNonNegNum(flags.crossfade, 2) : 2,
        transition: safeStr(flags.transition, 'fade'),
        codec: flags.cpu === true ? 'libx264' : (flags.codec && flags.codec !== true ? flags.codec : 'auto'),
        crf: flags.crf !== undefined ? parseInt(flags.crf, 10) : (prof?.crf ?? 19),
        cq: flags.cq !== undefined ? parseInt(flags.cq, 10) : (prof?.cq ?? 19),
        encoderPreset: flags['encoder-preset'] && flags['encoder-preset'] !== true ? flags['encoder-preset'] : undefined,
        audioBitrate: flags['audio-bitrate'] ? safeInt(flags['audio-bitrate'], 320) : 320,
        keepAudio: flags['no-audio'] !== true,
      });
      console.log(`\n  Loop complete: ${res.actualDuration.toFixed(1)}s (${res.loopCount}x seamless repeats, ${res.crossfade.toFixed(1)}s crossfade) in ${res.elapsed.toFixed(1)}s`);
      console.log(`  Output: ${res.outputPath}\n`);
      break;
    }

    case 'grade': {
      const flags = parseFlags(args.slice(1));
      reportFlagIssues('grade', flags);
      const pos = parsePositionals(args.slice(1));
      if (!pos[0] || (!flags.preset && !flags.lut && !flags.filter)) {
        console.error(`  Usage: ffmpeg-render-pro grade <input.mp4> --output=graded.mp4 --preset=<${Object.keys(COLOR_PRESETS).join('|')}> | --lut=file.cube | --filter=...`);
        process.exit(1);
      }
      const codec = flags.cpu === true
        ? 'libx264'
        : (flags.codec && flags.codec !== true ? flags.codec : (flags.gpu === true ? detectGPU().h264 : 'libx264'));
      const crf = flags.crf !== undefined ? parseInt(flags.crf, 10) : 18;
      await colorGrade({
        inputPath: path.resolve(pos[0]),
        outputPath: path.resolve(safeStr(flags.output, 'graded.mp4')),
        preset: flags.preset && flags.preset !== true ? flags.preset : undefined,
        lutPath: flags.lut && flags.lut !== true ? path.resolve(flags.lut) : undefined,
        filter: flags.filter && flags.filter !== true ? flags.filter : undefined,
        codec,
        crf,
        cq: flags.cq !== undefined ? parseInt(flags.cq, 10) : crf,
        encoderPreset: flags['encoder-preset'] && flags['encoder-preset'] !== true ? flags['encoder-preset'] : undefined,
        keepAudio: flags['keep-audio'] === true,
      });
      console.log(`\n  Grade complete -> ${path.resolve(safeStr(flags.output, 'graded.mp4'))}\n`);
      break;
    }

    case 'merge-audio': {
      const flags = parseFlags(args.slice(1));
      reportFlagIssues('merge-audio', flags);
      const pos = parsePositionals(args.slice(1));
      if (pos.length < 2) {
        console.error('  Usage: ffmpeg-render-pro merge-audio <video.mp4> <audio.mp3> --output=final.mp4 [--normalize] [--loudness=shorts|ambient]');
        process.exit(1);
      }
      const loudness = flags.loudness && flags.loudness !== true
        ? (isNaN(Number(flags.loudness)) ? flags.loudness : Number(flags.loudness))
        : 'ambient';
      await mergeAudio({
        videoPath: path.resolve(pos[0]),
        audioPath: path.resolve(pos[1]),
        outputPath: path.resolve(safeStr(flags.output, 'merged.mp4')),
        bitrate: safeInt(flags.bitrate, 320),
        loop: flags['no-loop'] !== true,
        normalize: flags.normalize === true || flags.loudness !== undefined || flags['two-pass'] === true,
        loudnessTarget: loudness,
        twoPass: flags['two-pass'] === true,
        fadeIn: flags['fade-in'] !== undefined ? safeNonNegNum(flags['fade-in'], 0) : 0,
        fadeOut: flags['fade-out'] !== undefined ? safeNonNegNum(flags['fade-out'], 0) : 0,
        padShort: flags['pad-short'] === true,
      });
      console.log(`\n  Audio merge complete -> ${path.resolve(safeStr(flags.output, 'merged.mp4'))}\n`);
      break;
    }

    case 'mix-audio': {
      const flags = parseFlags(args.slice(1));
      reportFlagIssues('mix-audio', flags);
      let cfg = {};
      if (flags.config && flags.config !== true) {
        cfg = JSON.parse(fs.readFileSync(path.resolve(flags.config), 'utf-8'));
      }
      const cliLayers = parseRepeatedFlag(args.slice(1), 'layer').map(parseLayerSpec);
      const cliAccents = parseRepeatedFlag(args.slice(1), 'accent').map(parseAccentSpec);
      const layers = cliLayers.length > 0 ? cliLayers : (cfg.layers || []);
      const accents = cliAccents.length > 0 ? cliAccents : (cfg.accents || []);
      if (layers.length === 0) {
        console.error('  Usage: ffmpeg-render-pro mix-audio --output=mix.mp3 --duration=60 --layer=main.wav:1.0 --layer=bg.wav:0.45 [--accent=fx.wav:20:0.16]');
        process.exit(1);
      }
      const loudness = flags.loudness && flags.loudness !== true
        ? (isNaN(Number(flags.loudness)) ? flags.loudness : Number(flags.loudness))
        : (cfg.loudnessTarget ?? 'ambient');
      const res = await mixAudio({
        outputPath: path.resolve(safeStr(flags.output, cfg.outputPath || 'mix.mp3')),
        videoPath: flags.video && flags.video !== true ? path.resolve(flags.video) : cfg.videoPath,
        duration: flags.duration !== undefined ? safeNum(flags.duration) : cfg.duration,
        layers,
        accents,
        normalize: flags['no-normalize'] === true ? false : (cfg.normalize ?? true),
        loudnessTarget: loudness,
        limiter: flags.limiter !== undefined ? safeNonNegNum(flags.limiter, 0.95) : (cfg.limiter ?? 0.95),
        fadeIn: flags['fade-in'] !== undefined ? safeNonNegNum(flags['fade-in'], 0) : (cfg.fadeIn ?? 0),
        fadeOut: flags['fade-out'] !== undefined ? safeNonNegNum(flags['fade-out'], 0) : (cfg.fadeOut ?? 0),
        bitrate: safeInt(flags.bitrate, cfg.bitrate ?? 320),
        sampleRate: safeInt(flags['sample-rate'], cfg.sampleRate ?? 44100),
      });
      console.log(`\n  Audio mix complete: ${res.layersCount} layer(s), ${res.accentsCount} accent(s), ${res.duration.toFixed(1)}s -> ${res.outputPath}\n`);
      break;
    }

    case 'concat': {
      const flags = parseFlags(args.slice(1));
      reportFlagIssues('concat', flags);
      const pos = parsePositionals(args.slice(1));
      if (pos.length < 2) {
        console.error('  Usage: ffmpeg-render-pro concat <part1.mp4> <part2.mp4> ... --output=joined.mp4 [--no-validate]');
        process.exit(1);
      }
      const outPath = path.resolve(safeStr(flags.output, 'joined.mp4'));
      await concatSegments(pos.map((p) => path.resolve(p)), outPath, { validate: flags['no-validate'] !== true });
      console.log(`\n  Concat complete: ${pos.length} clips -> ${outPath}\n`);
      break;
    }

    case 'render': {
      const flags = parseFlags(args.slice(1));
      reportFlagIssues('render', flags);
      const workerScript = args[1] && !args[1].startsWith('--') ? path.resolve(args[1]) : null;
      if (!workerScript) {
        console.error('  Usage: ffmpeg-render-pro render <worker-script.js> [options]');
        console.error('  Run ffmpeg-render-pro without arguments to see all options.');
        process.exit(1);
      }
      const prof = flags.profile ? getProfile(flags.profile) : null;
      const useGpu = flags.gpu === true;
      const explicitCodec = flags.codec && flags.codec !== true ? flags.codec : undefined;
      const codecArgs = (!useGpu && !explicitCodec) ? buildCodecArgs(flags) : null;

      await renderParallel({
        workerScript,
        outputPath: path.resolve(safeStr(flags.output, 'output.mp4')),
        width: flags.width ? safeInt(flags.width, 1920) : (prof?.width ?? 1920),
        height: flags.height ? safeInt(flags.height, 1080) : (prof?.height ?? 1080),
        fps: flags.fps ? safeInt(flags.fps, 60) : (prof?.fps ?? 60),
        duration: safeNum(flags.duration, 60),
        workerCount: flags.workers ? safeInt(flags.workers) : undefined,
        maxWorkers: flags['max-workers'] ? safeInt(flags['max-workers'], 8) : undefined,
        seed: safeSeed(flags.seed, 42),
        title: safeStr(flags.title, path.basename(workerScript, '.js')),
        codec: explicitCodec,
        useGpu,
        crf: flags.crf !== undefined ? parseInt(flags.crf, 10) : prof?.crf,
        cq: flags.cq !== undefined ? parseInt(flags.cq, 10) : prof?.cq,
        encoderPreset: flags['encoder-preset'] && flags['encoder-preset'] !== true ? flags['encoder-preset'] : undefined,
        dashboard: flags['no-dashboard'] !== true,
        autoOpen: flags['no-open'] !== true && flags['no-dashboard'] !== true,
        dashboardPort: safeInt(flags.port, 8080),
        dashboardLingerMs: flags['linger-ms'] !== undefined ? safeSeed(flags['linger-ms'], 30000) : undefined,
        workerData: codecArgs ? { codecArgs } : undefined,
      });
      break;
    }

    case 'benchmark': {
      const flags = parseFlags(args.slice(1));
      reportFlagIssues('benchmark', flags);
      const prof = flags.profile ? getProfile(flags.profile) : null;
      const exampleWorker = path.join(__dirname, '..', 'examples', 'basic-worker.js');
      const outputPath = path.resolve(safeStr(flags.output, 'benchmark-output.mp4'));
      const duration = safeNum(flags.duration, 5);
      const width = flags.width ? safeInt(flags.width, 1920) : (prof?.width ?? 1920);
      const height = flags.height ? safeInt(flags.height, 1080) : (prof?.height ?? 1080);
      const fps = flags.fps ? safeInt(flags.fps, 30) : (prof?.fps ?? 30);
      const useGpu = flags.gpu === true;
      const explicitCodec = flags.codec && flags.codec !== true ? flags.codec : undefined;
      const codecArgs = (!useGpu && !explicitCodec) ? buildCodecArgs(flags) : null;

      console.log('\n  ffmpeg-render-pro - Benchmark\n');
      console.log(`  Rendering ${duration}s test video at ${width}x${height} @ ${fps}fps\n`);

      const result = await renderParallel({
        workerScript: exampleWorker,
        outputPath,
        width, height, fps, duration,
        workerCount: flags.workers ? safeInt(flags.workers) : undefined,
        title: 'Benchmark',
        seed: 42,
        codec: explicitCodec,
        useGpu,
        crf: flags.crf !== undefined ? parseInt(flags.crf, 10) : prof?.crf,
        cq: flags.cq !== undefined ? parseInt(flags.cq, 10) : prof?.cq,
        encoderPreset: flags['encoder-preset'] && flags['encoder-preset'] !== true ? flags['encoder-preset'] : undefined,
        dashboard: flags['no-dashboard'] !== true,
        autoOpen: flags['no-open'] !== true && flags['no-dashboard'] !== true,
        dashboardPort: safeInt(flags.port, 8080),
        dashboardLingerMs: flags['linger-ms'] !== undefined ? safeSeed(flags['linger-ms'], 30000) : undefined,
        workerData: codecArgs ? { codecArgs } : undefined,
      });

      const avgFps = (result.totalFrames / result.elapsed).toFixed(1);
      console.log('');
      console.log('  === Benchmark Results ===');
      console.log(`  Frames:    ${result.totalFrames.toLocaleString()}`);
      console.log(`  Encoder:   ${result.codec}`);
      console.log(`  Time:      ${result.elapsed.toFixed(1)}s`);
      console.log(`  Avg FPS:   ${avgFps}`);
      console.log(`  Output:    ${result.outputPath}`);
      console.log('');
      break;
    }

    default:
      console.log(`
  ffmpeg-render-pro - Parallel video processing, rendering, looping, and audio

  Start here:
    ffmpeg-render-pro process raw.mp4 --profile=yt-short --target-duration=60 --interpolate=mci --output=short.mp4
    ffmpeg-render-pro benchmark             5s test render with live browser dashboard
    ffmpeg-render-pro init my-worker.js     Write a starter worker; edit renderFrame() only
    ffmpeg-render-pro render my-worker.js --duration=5

  Everyday video commands:
    process <video>           Resize, crop, speed/timelapse, optical-flow, grade/LUT in parallel
    sequence <frames-dir>     Turn a folder of images into an MP4 (optional LUT & target MB)
    loop <video>              Turn a clip into a seamless 1h/8h loop (crossfade + stream copy)
    mix-audio                 Mix bed layers + sparse accents (no volume crushing, YouTube LUFS)
    grade <video>             Apply a color preset, .cube LUT, or custom -vf filter
    merge-audio <vid> <aud>   Mux audio onto video (video stream-copied, optional 2-pass loudnorm)
    concat <a.mp4> <b.mp4>    Stream-copy join matching videos (validates by default)
    probe <file>              Show resolution, fps, duration, audio, and faststart status
    profiles                  List built-in profiles (yt-short, yt-ambient, yt-1080p, yt-4k, web-loop)

  Frame-by-frame code rendering:
    benchmark                 5s test render with live browser dashboard
    init [my-worker.js]       Write a starter worker; edit renderFrame() only
    render <worker.js>        Render frames across parallel worker threads

  System:
    info                      CPU cores, RAM, ffmpeg version, GPU + concurrent sessions
    detect-gpu                Probe hardware encoders (--cpu / --gpu)
    version                   Print installed version

  Common flags:
    --profile=yt-short        Apply a delivery profile (yt-short, yt-ambient, yt-1080p, yt-4k, web-loop)
    --gpu / --cpu             Prefer hardware encoding or force CPU libx264
    --crf=18 / --cq=18        Quality (0-51, lower is better)
    --no-dashboard            Disable live dashboard (--no-open serves without opening browser)
    --linger-ms=0             Exit immediately when done (default 30000 on render/benchmark)

  Examples:
    ffmpeg-render-pro process raw.mp4 --profile=yt-short --target-duration=60 --interpolate=mci --output=short.mp4
    ffmpeg-render-pro sequence ./frames --fps=30 --lut=curve.cube --max-mb=10 --output=timelapse.mp4
    ffmpeg-render-pro loop rain.mp4 --duration=3600 --crossfade=3 --output=rain-1hr.mp4
    ffmpeg-render-pro mix-audio --output=mix.mp3 --duration=600 --layer=rain.wav:1.0 --layer=wind.wav:0.45 --loudness=ambient
    ffmpeg-render-pro render my-worker.js --profile=yt-short --gpu --duration=30 --output=out.mp4
`);
  }
}

module.exports = {
  parseFlags,
  parsePositionals,
  parseRepeatedFlag,
  parseLayerSpec,
  parseAccentSpec,
  validateFlags,
  buildCodecArgs,
  writeStarterWorker,
  STARTER_WORKER,
  safeInt,
  safeNum,
  safeSeed,
  safeStr,
  KNOWN_FLAGS,
  X264_PRESETS,
};

if (require.main === module) {
  main().catch(err => {
    console.error('\n  Error:', err.message);
    if (!process.env.FFMPEG_RENDER_PRO_DEBUG) {
      console.error('  (Set FFMPEG_RENDER_PRO_DEBUG=1 for a full stack trace.)\n');
    } else {
      console.error(err.stack || err);
    }
    process.exit(1);
  });
}
