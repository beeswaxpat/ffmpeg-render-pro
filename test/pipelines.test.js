#!/usr/bin/env node
/**
 * Pipeline Tests - ffmpeg-render-pro v1.6.0
 *
 * End-to-end coverage for the new high-level pipelines and upgraded modules:
 *   - probeMedia + isFaststart
 *   - PROFILES / getProfile / listProfiles
 *   - processVideo (parallel chunks, resize cover/contain, targetDuration, minterpolate blend/mci, LUT)
 *   - renderSequence (natural-sorted image dir, 1D .cube LUT, per-frame labels, targetBytes CRF search)
 *   - buildLoop (seamless crossfade + stream-copy expansion with audio)
 *   - mixAudio (bed layers + timed sparse accents + limiter + loudness, standalone and video-muxed)
 *   - mergeAudio (shorts -14 LUFS, 2-pass loudnorm, fadeIn/fadeOut, padShort)
 *   - colorGrade (.cube LUT + lunar/solar/deep-space presets + BT.709 tags)
 *   - parallel GPU renderParallel({ useGpu: true }) when hardware GPU is available
 */
const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const lib = require('../src/index.js');

let passed = 0;
const failures = [];

function report(name, err) {
  if (err) {
    failures.push({ name, err });
    console.log(`  FAIL ${name}: ${err.message}`);
  } else {
    passed++;
    console.log(`  PASS ${name}`);
  }
}

async function step(name, fn) {
  try {
    await fn();
    report(name, null);
  } catch (err) {
    report(name, err);
  }
}

function runFfmpeg(args, label) {
  const r = spawnSync(lib.ffmpegBin(), args, { encoding: 'utf-8', timeout: 60000 });
  if (r.status !== 0) throw new Error(`${label} failed: ${r.stderr}`);
}

/** Write a valid 32-entry identity-ish 1D .cube LUT (slight gamma lift). */
function writeTestCubeLut(dest) {
  const lines = ['TITLE "Test 1D Curve"', 'LUT_1D_SIZE 32', 'DOMAIN_MIN 0.0 0.0 0.0', 'DOMAIN_MAX 1.0 1.0 1.0'];
  for (let i = 0; i < 32; i++) {
    const x = i / 31;
    const y = Math.pow(x, 0.92).toFixed(6);
    lines.push(`${y} ${y} ${y}`);
  }
  fs.writeFileSync(dest, lines.join('\n') + '\n');
}

async function main() {
  console.log('\n  ffmpeg-render-pro - pipeline tests\n');

  // --- Profiles (pure JS, always runs) ---
  await step('PROFILES includes yt-short, yt-ambient, web-loop and rejects unknown names', () => {
    const shortProf = lib.getProfile('yt-short');
    assert.strictEqual(shortProf.width, 1080);
    assert.strictEqual(shortProf.height, 1920);
    assert.strictEqual(shortProf.fps, 30);
    assert.strictEqual(shortProf.loudnessTarget, 'shorts');
    assert.ok(lib.listProfiles().length >= 6);
    assert.throws(() => lib.getProfile('not-a-profile'), /Unknown profile/);
  });

  const ff = lib.checkFFmpeg();
  if (!ff.available) {
    console.log('  !! ffmpeg not on PATH - skipping ffmpeg pipeline tests\n');
    process.exit(0);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ffmpeg-render-pro-pipe-'));
  try {
    // Generate small synthetic fixtures: 4s test video with audio + 2 audio tracks + 1D LUT + 6 images
    const srcVideo = path.join(tmp, 'src-4s.mp4');
    runFfmpeg([
      '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=20:duration=4',
      '-f', 'lavfi', '-i', 'sine=frequency=220:duration=4',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart',
      srcVideo,
    ], 'make srcVideo');

    const audioMain = path.join(tmp, 'main.wav');
    const audioBg = path.join(tmp, 'bg.wav');
    const audioAccent = path.join(tmp, 'accent.wav');
    runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=180:duration=2', '-ac', '2', audioMain], 'make main.wav');
    runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=90:duration=1.5', '-ac', '2', audioBg], 'make bg.wav');
    runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=660:duration=0.4', '-ac', '2', audioAccent], 'make accent.wav');

    const lutPath = path.join(tmp, 'lift.cube');
    writeTestCubeLut(lutPath);

    const framesDir = path.join(tmp, 'frames');
    fs.mkdirSync(framesDir, { recursive: true });
    for (let i = 1; i <= 6; i++) {
      const f = path.join(framesDir, `frame_${i}.png`);
      runFfmpeg([
        '-y', '-f', 'lavfi', '-i', `color=c=0x102030:s=160x160:d=1`,
        '-frames:v', '1', f,
      ], `make frame ${i}`);
    }

    // 1. probeMedia + isFaststart
    await step('probeMedia reads video/audio streams and isFaststart returns true', async () => {
      const info = await lib.probeMedia(srcVideo);
      assert.ok(info.video);
      assert.strictEqual(info.video.width, 320);
      assert.strictEqual(info.video.height, 240);
      assert.strictEqual(Math.round(info.video.fps), 20);
      assert.ok(info.audio);
      assert.strictEqual(lib.isFaststart(srcVideo), true);
    });

    // 2. processVideo: 2-worker parallel resize + targetDuration + blend interpolation + LUT
    await step('processVideo runs 2 parallel workers with resize, targetDuration, blend interpolation and LUT', async () => {
      const out = path.join(tmp, 'proc-parallel.mp4');
      const res = await lib.processVideo({
        inputPath: srcVideo,
        outputPath: out,
        start: 0.5,
        duration: 2.0,
        targetDuration: 4.0,
        width: 180,
        height: 320,
        fit: 'cover',
        fps: 24,
        interpolate: 'blend',
        lutPath,
        preset: 'lunar',
        codec: 'libx264',
        workers: 2,
        dashboard: false,
        quiet: true,
      });
      assert.strictEqual(res.workers, 2);
      assert.strictEqual(res.width, 180);
      assert.strictEqual(res.height, 320);
      const p = await lib.probeMedia(out);
      assert.strictEqual(p.video.width, 180);
      assert.strictEqual(p.video.height, 320);
      assert.ok(Math.abs(p.duration - 4.0) <= 0.25, `expected ~4.0s, got ${p.duration}s`);
      assert.strictEqual(p.video.colorSpace, 'bt709');
      assert.strictEqual(lib.isFaststart(out), true);
    });

    // 2b. processVideo: parallel resize keeping audio stays in A/V sync
    await step('processVideo parallel resize with keepAudio preserves full duration and A/V sync', async () => {
      const out = path.join(tmp, 'proc-keep-audio.mp4');
      await lib.processVideo({
        inputPath: srcVideo,
        outputPath: out,
        width: 160,
        height: 120,
        codec: 'libx264',
        workers: 2,
        keepAudio: true,
        dashboard: false,
        quiet: true,
      });
      const p = await lib.probeMedia(out);
      assert.ok(p.audio, 'audio stream preserved');
      assert.ok(Math.abs(p.video.duration - 4.0) <= 0.25, `expected ~4.0s video, got ${p.video.duration}s`);
      assert.ok(Math.abs(p.video.duration - p.audio.duration) <= 0.15, `A/V drift too high: v=${p.video.duration} a=${p.audio.duration}`);
    });

    // 3. renderSequence: natural-sorted dir + LUT + optional labels + targetBytes CRF search
    const { hasDrawtextFilter } = require('../src/core/sequence-renderer.js');
    const canDrawtext = hasDrawtextFilter();
    await step(`renderSequence renders image dir with LUT${canDrawtext ? ', per-frame labels,' : ''} and targetBytes`, async () => {
      const out = path.join(tmp, 'seq.mp4');
      const res = await lib.renderSequence({
        inputDir: framesDir,
        outputPath: out,
        fps: 6,
        width: 160,
        height: 160,
        lutPath,
        ...(canDrawtext ? { labels: (_f, idx) => `2026-12-10 0${idx}:00 UTC` } : {}),
        codec: 'libx264',
        targetBytes: { min: 1000, max: 500000 },
      });
      assert.strictEqual(res.frames, 6);
      assert.strictEqual(res.faststart, true);
      const p = await lib.probeMedia(out, { countFrames: true });
      assert.strictEqual(p.video.frames, 6);
      assert.strictEqual(p.video.width, 160);
      assert.strictEqual(p.video.colorSpace, 'bt709');
    });

    // 4. buildLoop: seamless crossfade + stream-copy expansion (with audio)
    await step('buildLoop builds a seamless crossfaded 7s loop from a 4s clip with audio', async () => {
      const out = path.join(tmp, 'loop-7s.mp4');
      const res = await lib.buildLoop({
        inputPath: srcVideo,
        outputPath: out,
        targetDuration: 7.0,
        crossfade: 0.5,
        codec: 'libx264',
      });
      assert.ok(res.loopCount >= 2);
      const p = await lib.probeMedia(out);
      assert.ok(Math.abs(p.duration - 7.0) <= 0.4, `expected ~7s, got ${p.duration}s`);
      assert.ok(p.audio, 'audio stream preserved');
      assert.ok(Math.abs(p.video.duration - p.audio.duration) <= 0.15, `loop A/V drift: v=${p.video.duration} a=${p.audio.duration}`);
      assert.strictEqual(lib.isFaststart(out), true);
    });

    // 5. mixAudio: 2 bed layers + 1 timed accent (standalone MP3)
    await step('mixAudio mixes 2 bed layers + timed accent into normalized stereo mp3', async () => {
      const out = path.join(tmp, 'mix.mp3');
      const res = await lib.mixAudio({
        outputPath: out,
        duration: 3.0,
        layers: [
          { path: audioMain, volume: 1.0, loop: true },
          { path: audioBg, volume: 0.45, loop: true },
        ],
        accents: [
          { path: audioAccent, at: 1.0, volume: 0.16, fadeIn: 0.1, fadeOut: 0.1 },
        ],
        loudnessTarget: 'ambient',
        fadeIn: 0.2,
        fadeOut: 0.3,
      });
      assert.strictEqual(res.layersCount, 2);
      assert.strictEqual(res.accentsCount, 1);
      assert.strictEqual(res.muxedVideo, false);
      const p = await lib.probeMedia(out);
      assert.ok(p.audio);
      assert.strictEqual(p.audio.channels, 2);
      assert.ok(Math.abs(p.duration - 3.0) <= 0.3, `expected ~3s, got ${p.duration}s`);
    });

    // 6. mixAudio muxed directly onto video (stream-copied video)
    await step('mixAudio muxes multi-layer soundtrack directly onto video with stream copy', async () => {
      const out = path.join(tmp, 'muxed.mp4');
      const res = await lib.mixAudio({
        outputPath: out,
        videoPath: srcVideo,
        layers: [
          { path: audioMain, volume: 1.0 },
          { path: audioBg, volume: 0.4 },
        ],
        loudnessTarget: 'shorts',
      });
      assert.strictEqual(res.muxedVideo, true);
      const p = await lib.probeMedia(out);
      assert.strictEqual(p.video.width, 320);
      assert.strictEqual(p.audio.codec, 'aac');
      assert.strictEqual(lib.isFaststart(out), true);
    });

    // 7. mergeAudio upgraded options: 2-pass loudnorm + shorts + fadeIn/Out + padShort
    await step('mergeAudio supports twoPass loudnorm, shorts target, fades, and padShort', async () => {
      const out = path.join(tmp, 'merge-2pass.mp4');
      await lib.mergeAudio({
        videoPath: srcVideo,
        audioPath: audioAccent,
        outputPath: out,
        loop: false,
        padShort: true,
        normalize: true,
        loudnessTarget: 'shorts',
        twoPass: true,
        fadeIn: 0.2,
        fadeOut: 0.2,
      });
      const p = await lib.probeMedia(out);
      // padShort keeps the full 4s video instead of truncating to 0.4s audio!
      assert.ok(Math.abs(p.duration - 4.0) <= 0.3, `expected ~4s with padShort, got ${p.duration}s`);
      assert.strictEqual(p.audio.codec, 'aac');
    });

    // 8. colorGrade with .cube LUT + solar preset + BT.709 color tag
    await step('colorGrade applies .cube LUT + solar preset and tags BT.709', async () => {
      const out = path.join(tmp, 'graded-lut.mp4');
      await lib.colorGrade({
        inputPath: srcVideo,
        outputPath: out,
        lutPath,
        preset: 'solar',
        codec: 'libx264',
        encoderPreset: 'ultrafast',
      });
      const p = await lib.probeMedia(out);
      assert.strictEqual(p.video.colorSpace, 'bt709');
      assert.strictEqual(lib.isFaststart(out), true);
    });

    // 9. Parallel GPU renderParallel (when hardware GPU is available)
    const gpu = lib.detectGPU();
    if (gpu.isGpu) {
      await step(`renderParallel({ useGpu: true }) renders parallel segments on ${gpu.h264} (maxSessions=${gpu.maxSessions})`, async () => {
        const out = path.join(tmp, 'gpu-parallel.mp4');
        const res = await lib.renderParallel({
          workerScript: path.join(__dirname, '..', 'examples', 'starter-worker.js'),
          outputPath: out,
          width: 320,
          height: 240,
          fps: 10,
          duration: 1.0,
          workerCount: Math.min(4, gpu.maxSessions || 1),
          useGpu: true,
          dashboard: false,
          quiet: true,
        });
        assert.strictEqual(res.codec, gpu.h264);
        assert.strictEqual(res.totalFrames, 10);
        const p = await lib.probeMedia(out, { countFrames: true });
        assert.strictEqual(p.video.frames, 10);
        assert.strictEqual(p.video.colorSpace, 'bt709');
      });
    } else {
      console.log('  SKIP parallel GPU render test (no hardware GPU detected on this machine)');
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }

  console.log(`\n  ${passed} passed, ${failures.length} failed\n`);
  if (failures.length > 0) process.exit(1);
  console.log('  All pipeline tests passed.\n');
}

main().catch((err) => {
  console.error('Pipeline test harness error:', err);
  process.exit(2);
});
