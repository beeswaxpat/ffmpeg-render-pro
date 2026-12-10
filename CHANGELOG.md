# Changelog

All notable changes to `ffmpeg-render-pro` are documented in this file.
This project follows [Semantic Versioning](https://semver.org/).

## [1.6.1] - 2026-12-10

Cleanup and cross-platform polish patch on top of `1.6.0`.

### Fixed
- **macOS `renderSequence` without `drawtext`:** Added a `hasDrawtextFilter()` check so passing `labels` on FFmpeg builds compiled without `libfreetype` (such as Homebrew's default macOS formula) fails with a clear message instead of a raw FFmpeg filtergraph error, and `test/pipelines.test.js` skips only the `labels` option on those builds so the full 12-runner CI matrix passes.
- **MCP Registry metadata:** Trimmed `server.json` description under the 100-character registry limit and added a test guard in `test/mcp-smoke.js`. Extended the npm post-publish check window in `release.yml` to 240s.
- **Docs & packaging cleanup:** Removed the dead `store.chronoverify.com` cookbook link from `README.md`, made MCP setup instructions client-agnostic and removed `.claude/` from the published npm tarball.

## [1.6.0] - 2026-12-10

Major capability and performance upgrade while staying backward-compatible with `1.5.x`. Adds parallel video processing, image-sequence rendering, long-form crossfade looping, multi-layer ambient audio mixing, delivery profiles, parallel GPU encoding, BT.709 color tagging, and five new MCP tools.

### Added

- **Parallel video processing (`processVideo`, CLI `process`, MCP `process_video`):** Splits source videos into parallel FFmpeg chunks with hybrid frame-accurate seeking and overlap trimming so optical-flow `minterpolate` (`mci` or `blend`) runs across multiple workers without boundary glitches. Downscales before heavy filters and upscales after optical flow for faster renders. Supports pre-scale/crop (`cover`, `contain`, `stretch`), `--start`, `--duration`, `--target-duration`, `--speed`, `.cube` LUTs, color presets, GPU encoding, and live dashboard / MCP progress via FFmpeg `-progress pipe:1`.
- **Image sequence renderer (`renderSequence`, CLI `sequence`, MCP `render_sequence`):** Natural-sorted folder or explicit file list to MP4 via `ffconcat`, with optional `.cube` 1D/3D LUTs, per-frame captions (`file_packet_meta` + `drawtext`), BT.709 color tags, and automatic log-slope CRF search to hit a `--max-mb` / `targetBytes` budget.
- **Long-form loop builder (`buildLoop`, CLI `loop`, MCP `build_loop`):** Crossfades the clip's opening onto its tail once (`xfade` + `acrossfade`) with frame-locked video/audio durations so multi-hour loops stay in A/V sync, then repeats the master via instant `-c copy` concat to build 1-hour or 8-hour loops in seconds.
- **Multi-layer ambient audio mixer (`mixAudio`, CLI `mix-audio`, MCP `mix_audio`):** Combines bed layers and sparse timed accents with `amix normalize=0` (no volume crushing), `alimiter=limit=0.95`, YouTube loudness targets (`shorts` -14 LUFS, `ambient` -22 LUFS, `sleep` -24 LUFS), and optional zero-reencode video muxing.
- **Delivery profiles (`PROFILES`, `getProfile`, `listProfiles`, CLI `profiles` / `--profile=...`):** Built-in `yt-short`, `yt-short-60`, `yt-ambient`, `yt-1080p`, `yt-4k`, and `web-loop` targets usable across `process`, `sequence`, `render`, and `benchmark`.
- **Media probing & faststart inspection (`probeMedia`, `probeMediaSync`, `isFaststart`, CLI `probe`, MCP `probe_video`):** Structured ffprobe output plus a zero-spawn MP4 box check confirming `moov` precedes `mdat`.
- **Parallel GPU session detection (`probeMaxSessions`, `detectGPU().maxSessions`):** Probes actual concurrent GPU encode capacity (e.g. 8 on modern GeForce drivers) and caches it in `gpu-cache.json` (cache schema bumped to v4). Enables parallel GPU encoding via `renderParallel({ useGpu: true })` or CLI `--gpu`, with automatic fallback to CPU for tiny frames below hardware minimums (`<160px`).
- **Standalone CLI commands for `grade`, `merge-audio`, and `concat`.**
- **Color grading upgrades:** `.cube` LUT support (auto-detects `lut1d` vs `lut3d`), three space/night presets (`lunar`, `solar`, `deep-space`), and BT.709 color tagging.
- **Audio merge upgrades:** `loudnessTarget` (`shorts`, `ambient`, `youtube`, `sleep`, or numeric LUFS), two-pass linear `loudnorm` (`twoPass: true`), `fadeIn`, `fadeOut`, and `padShort`.

### Improved

- **Faster parallel CPU renders:** Auto-caps per-worker `-threads` (`Math.floor(cpuCores / workers)`) to prevent x264 thread oversubscription across 8 parallel FFmpeg processes.
- **No wasted disk rewrites on temp segments:** Drops `-movflags +faststart` on intermediate parallel segments (keeping it on final outputs and `concatSegments`).
- **Cleaner NVENC quality:** `h264_nvenc` and `hevc_nvenc` now pass explicit `-rc vbr -cq <N> -b:v 0 -spatial-aq 1`.
- **BT.709 limited-range color tagging** across `createEncoder`, `colorGrade`, `processVideo`, `renderSequence`, `buildLoop`, and bundled workers so YouTube and browsers keep dark scenes accurate.
- **Shorter, practical README:** Rewritten around copy-paste commands for everyday video workflows and code rendering (~130 lines, half the previous length).

### Fixed

- **`createEncoder.writeFrame()` close-during-drain hang:** Now settles if FFmpeg exits before emitting a stdin error.
- **Stale binary caches:** `checkFFmpeg()`, `getEncodersList()`, and `hasFfprobe()` now key their caches on the resolved binary path so changing `FFMPEG_RENDER_PRO_FFMPEG` / `_FFPROBE` mid-process takes effect immediately.
- **Parallel segment probing in `concatSegments`:** Probes inputs concurrently with `Promise.all` instead of sequentially.
- **Atomic dashboard JSON writes:** `ProgressTracker` writes temp-then-rename so polling never sees half-written JSON.
- **Worker retry state cleanup:** `renderParallel` now resets worker state tracking sets and drops dead handles on retry.
- **Zero `npm audit` vulnerabilities:** Upgraded `@modelcontextprotocol/sdk` to `^1.32.2`, `zod` to `^4.6.7`, and refreshed transitive lockfile dependencies.

### Tests

- Added `test/pipelines.test.js` covering `processVideo`, `renderSequence`, `buildLoop`, `mixAudio`, `mergeAudio` 2-pass/fades/padShort, `colorGrade` `.cube` LUTs, `probeMedia`/`isFaststart`, `PROFILES`, and real parallel GPU encoding. Expanded `test/mcp-smoke.js` and `.github/workflows/docker.yml` to verify all 12 MCP tools.

## [1.5.2] - 2026-09-04

Dependency hygiene, four small fixes, and a shorter path to a first render. Fully backward-compatible: every CLI flag, API signature, MCP tool name, worker contract, and checkpoint file format from 1.5.x works unchanged.

### Fixed

- **`npm audit` is clean on install.** The pinned MCP SDK (1.29.0) pulled in seven advisories (three high) through its HTTP transport dependencies, code this stdio server never runs but every `npm install` reported. `@modelcontextprotocol/sdk` moves to `^1.30.0` and `zod` to `^3.25.76` (the SDK's peer range); the tree now audits to zero.
- **`renderParallel({ quiet: true })` is byte-clean on stdout with the dashboard on.** The dashboard URL box bypassed quiet mode because `silent` was never passed through to `startDashboard`. The URL is now announced on stderr instead. The MCP server was unaffected (it remaps console output before loading anything); library callers were.
- **The post-render output check honors `FFMPEG_RENDER_PRO_FFPROBE`.** It spawned a literal `ffprobe` from PATH, so installs using the env-var override silently skipped the check.
- **`colorGrade` with a VA-API codec keeps the grade.** The encoder's required `format=nv12,hwupload` filter is now merged into the grade chain as one `-vf`; previously ffmpeg kept only the encoder's filter and dropped the grade. Output for every other codec is unchanged. `buildColorGradeArgs` is exported from the module for tests.
- `getConfig()` uses the float-safe `computeTotalFrames()` like the renderer does.

### Added

- **`ffmpeg-render-pro init [my-worker.js]`** writes a starter worker into the current folder and prints the next two commands. The starter (`examples/starter-worker.js`) is a short file where only `renderFrame(frameNum, buffer)` needs editing; the ffmpeg pipe, backpressure, progress, and done/error plumbing are already there. `--force` overwrites. Works before ffmpeg is installed.
- **`get_worker_template` returns `starterPath` and `starterSource`** alongside the existing `templatePath` and `templateSource`, and its text now opens with the copy-and-edit-renderFrame recipe. Additive: existing fields are unchanged.
- The CLI help text opens with a three-command "Start here" block.
- CI matrix adds Node 24.
- **npm trusted publishing.** A tag push now publishes to npm from GitHub Actions through OIDC (`.github/workflows/release.yml`), with no publish token anywhere and a provenance attestation on every release. The workflow refuses to publish when the tag does not match `package.json` and `server.json`, runs the full test suite with real ffmpeg as the gate, and then publishes `server.json` to the MCP Registry in a second job that waits for npm to confirm the version. This replaces `publish-mcp.yml`.

### Changed

- **README rewritten around getting to a first render**: a three-command start, the worker contract as two tables instead of a 75-line inline script (`init` gives you the file), one MCP install method per client, and no duplicated changelog or test-file listing. About 1,900 words, down from 4,000. `llms.txt` follows the same shape.

### Tests

- 241 checks grew to 255: `init` (copy, refuse-overwrite, `--force`, nested dirs, end-to-end), quiet mode with the dashboard on, VA-API grade argv composition, an end-to-end `init` then `render` of the starter worker with an exact frame count, and the new `get_worker_template` fields.

## [1.5.1] - 2026-08-08

Packaging and presentation only. No runtime code changed.

### Added

- **README: NVENC Quick Reference.** The capability probe, the `h264_nvenc` encode command, and the 145px zero-byte trap, lifted from the ffmpeg Render Cookbook with a link to it.

- **`Dockerfile` and `.dockerignore`.** node:20-slim plus ffmpeg, production dependencies only, non-root, with the stdio MCP server as the entrypoint. Run it with `docker run -i --rm ffmpeg-render-pro`.
- **`Docker` CI workflow.** Builds the image, checks ffmpeg and ffprobe are on PATH, then drives a real MCP handshake through the container and asserts all seven tools come back over stdio.
- **`tools/gen-banner.mjs`.** Renders `assets/banner.txt` to `assets/banner.svg`.

### Changed

- **The README banner is now an SVG instead of a fenced ASCII block.** Terminals and GitHub scroll a 58-column box; directory sites wrap it, and the art came apart on narrow screens. Block characters become merged rects so the letterforms do not depend on the viewer's monospace font, and the cell grid is drawn deliberately rather than falling out of abutting rects, so it looks the same at every scale. The ASCII original remains at `assets/banner.txt`.

## [1.5.0] - 2026-07-16

A reliability and agent-integration pass. Fully backward-compatible: every CLI flag, API signature, MCP tool name, worker contract, and checkpoint file format from 1.4.x works unchanged; all changes are additive.

### Fixed

- **`generateCheckpoints` off-by-one.** A checkpoint labeled frame F embedded F+1 updates, so a checkpoint-resumed worker rendered state one frame ahead of a sequential render, breaking the identical-to-sequential guarantee. Checkpoints regenerated on 1.5.0 embed exactly F updates, matching the documented fast-forward recipe. Renders resumed from pre-1.5.0 checkpoint dirs keep the old one-frame skew until regenerated; the file format is unchanged.
- **`restoreCheckpoint` now restores falsy-but-valid states.** `0`, `''`, `false`, and `null` are legitimate `getState()` output that `saveCheckpoint` stores; restore previously skipped them silently.
- **Fractional fps x duration no longer drops a frame to float error.** 25fps x 4.6s renders 115 frames, not 114 (`25 * 4.6 === 114.99999999999999` in doubles). The float-safe helper is exported as `computeTotalFrames(fps, duration)`.
- **Failed renders await worker-thread termination before removing the temp dir.** `terminate()` is async and each worker's ffmpeg child holds its segment file open, so the early `rmSync` hit EBUSY/EPERM on Windows and silently leaked multi-GB temp dirs.
- **VA-API on Linux actually works now.** The validation probe and the codec args both include device init (`-init_hw_device vaapi`) and the required `format=nv12,hwupload` filter; previously every Linux AMD/Intel GPU failed the bare probe and silently fell back to CPU. No device path is hardcoded; ffmpeg picks the default DRM node.
- **VideoToolbox validation and quality mapping.** Encoder validation now probes with the exact production args, so Intel Macs (where VideoToolbox rejects `-q:v`) fall back to CPU at detection time instead of failing at render time. The quality mapping was inverted (VT's `-q:v` is 1-100 where higher is better, the opposite of crf/cq); it is now `q = clamp(round(100 - 2*cq), 1, 100)`, so cq 20 maps to `-q:v 60`.
- **Intel Quick Sync removed from the macOS encoder candidate lists.** QSV does not exist on macOS.
- **GPU cache schema bumped to v3** because probe semantics changed; expect one re-probe per machine after upgrading.
- **`concatSegments` validates segment compatibility before concatenating.** Each input is probed with ffprobe (one spawn per segment) and codec, width, height, fps, and pixel-format mismatches are rejected up front; ffmpeg itself accepts mismatched inputs and writes a silently corrupt file. A new third options param `{ validate: false }` skips the probes; when ffprobe is missing the check is skipped with a stderr warning.
- **POSIX filenames containing backslashes are no longer corrupted in the concat list file.** The path-separator rewrite now runs on win32 only (backslash is a legal filename character on POSIX).
- **CLI `parseFlags` splits on the first `=` only**, so `--title=A=B` parses as `A=B`. Same fix in `examples/render-test.js`.
- **The dashboard HTTP server survives post-listen runtime errors.** A server error after startup (for example EMFILE during accept) prints one stderr warning instead of crashing the render.
- **Stale preview JSON no longer causes an instant false RENDER COMPLETE on re-renders.** `ProgressTracker.start()` clears leftover `global.json` / `worker-*.json` from a previous render into the same output dir.
- **The dashboard phase strip renders all 8 phases** (added spawning, grading, and merging-audio) plus a safe fallback for unknown future phases.
- **MCP stdio protocol corruption fixed.** Renders run quiet, all console output routes to stderr, and stdout carries only JSON-RPC frames (enforced by a test that audits every stdout byte).
- **MCP `color_grade` / `merge_audio` / `concat_videos` return an actionable install/env-var error when ffmpeg is missing** instead of a raw spawn ENOENT.
- **Example worker hardened** (`examples/basic-worker.js`): frame buffers under 64KB are copied before write (streams can queue small chunks by reference, so reusing the buffer corrupted queued frames); ffmpeg stderr is captured with an 8KB tail cap and included in error messages; stdin EPIPE is handled; and the done/error close race is guarded (never `done` after `error`).

### Added

- **`renderParallel` option `signal`** (AbortSignal): abort stops workers, cleans temp files, and rejects with an error whose `name` is `'AbortError'`.
- **`renderParallel` option `quiet`**: keeps stdout byte-clean (status to stderr, terminal ticker disabled, dashboard JSON unaffected). This is how the MCP server runs every render.
- **One-shot automatic retry** of a failed worker's frame range before the render is failed. A stderr warning names the worker and attempt; the retried segment uses a fresh path because the first attempt's ffmpeg child may still hold the original file open.
- **Post-render output verification**: one cheap ffprobe metadata check warns on stderr if the output is shorter than requested. It never fails the render and is silent when ffprobe is missing.
- **Render failures surface on the live dashboard.** New `ProgressTracker.fail(message)` writes a terminal `error` phase; the dashboard shows a red RENDER FAILED banner and stops polling, and the browser tab title shows FAILED.
- **Live overall percent in the dashboard browser tab title** while rendering; the terminal ticker header gained an overall summary line (elapsed, percent, fps, ETA).
- **`ProgressTracker` constructor option `terminalStream`** (default `process.stdout`; `null` disables the terminal ticker while JSON keeps writing).
- **`FFMPEG_RENDER_PRO_FFMPEG` / `FFMPEG_RENDER_PRO_FFPROBE` env vars** for ffmpeg installs that are not on PATH. When only the former is set, the sibling ffprobe next to it is derived automatically. Both are read at call time, so long-lived processes pick up changes without a restart, and error messages mention them.
- **`FFMPEG_RENDER_PRO_CACHE_DIR` env var** overrides the GPU cache directory (default `~/.ffmpeg-render-pro`).
- **CLI: `--crf=NN` (0-51) and `--encoder-preset=NAME` (x264 preset names) on `render` and `benchmark`**, piped to workers via `workerData.codecArgs`. Unknown flags warn on stderr and continue; unparseable numeric flag values exit 1 with a clear error (previously they silently used defaults).
- **MCP: `notifications/progress` during `render_video`** (2s cadence plus start and end frames) when the client sends a `progressToken`; client cancellation aborts the render cleanly.
- **MCP: new `get_worker_template` tool** returning the full worker contract plus the bundled reference worker source; its `templatePath` is usable directly as `worker_script`.
- **MCP: every tool declares `outputSchema` and returns `structuredContent`** alongside its text. Annotations added: `destructiveHint` on the four writers, `readOnlyHint` on the probes, `openWorldHint: false` everywhere.
- **MCP: `concat_videos` gained a `validate` param** (default true). Input schemas tightened to the runtime limits (int/min/max), and descriptions rewritten for agent intent-matching with all defaults and units stated (`render_video` fps default stays 30; the CLI default is 60).
- **Library re-exports**: `getEncoderIO`, `getEncoderCandidates`, `validateEncoder`, `computeTotalFrames`, `ffmpegBin`, `ffprobeBin` are now on the package root.
- **`getEncoderIO(encoder, opts)`** returns `{ inputArgs, filter, outputArgs }` (`getCodecArgs` composes them). Callers that pass their own `-vf` must merge `getEncoderIO().filter` into their chain; ffmpeg only honors the last `-vf` per stream, which matters for VA-API combined with custom grade filters.
- **CI: a GitHub Actions test matrix** (Ubuntu/Windows/macOS x Node 18/20/22) with real ffmpeg installs.
- **The npm tarball now ships the Claude Code skill** (`.claude/`) **and `llms.txt`**, a machine-readable orientation file for AI agents.

### Changed

- **Internal segment concat skips the per-segment ffprobe validation** (segments are uniform by construction from the same worker recipe); the missing/empty-segment checks still run.
- **The publish workflow pins `mcp-publisher` to a checksummed release** (previously unpinned latest, downloaded with an OIDC token in scope).
- **The stale repo-root `preview/` directory was removed** (runtime artifact; the dashboard source lives at `src/dashboard/dashboard.html`).

### Tests

- 81 tests grew to 241 across 12 suites. New: checkpoint semantics (including the off-by-one regression), concat validation and quoting (spaces/apostrophes), GPU cache lifecycle plus codec args for all 11 encoders, dashboard HTTP server and the ProgressTracker JSON contract, CLI parsing and validation, ffmpeg-bin env overrides, renderer failure injection (worker error/throw/silent-exit/retry/abort plus quiet-stdout hygiene), `createEncoder` backpressure and error paths, and `mergeAudio` loop/normalize paths.
- The MCP smoke test expanded to 22 checks, including a real render over stdio, a stdout protocol-hygiene audit of every byte, progress-notification assertions, and server.json drift guards (name and version must match package.json).
- The e2e suite adds a seed determinism regression: seed 0 renders byte-identical `framemd5` across runs, and seed 1 produces different frames.

## [1.4.0] - 2026-07-03

A Claude Fable 5 review pass: GPU detection fixed on modern ffmpeg, faster frame generation, and new dashboard controls. Fully backward-compatible: every CLI command, API signature, MCP tool name, and worker contract from 1.3.x works unchanged.

### Fixed (the important one)

- **GPU encoders were reported as unavailable on healthy NVIDIA systems.** The 1-frame validation encode probed at 64x64, which is below H.264 NVENC's minimum resolution (145px wide), so the probe failed with `Invalid argument` and every render silently fell back to CPU. The probe now uses 256x256, which clears every known hardware minimum. Verified on a GTX 1660 SUPER with ffmpeg 8.0.1: 1.3.2 reported "NO (CPU fallback)", 1.4.0 detects both `h264_nvenc` and `hevc_nvenc`. The detection cache carries a schema version now, so upgraded installs re-probe immediately instead of trusting up to 7 days of cached false negatives.

### Fixed (correctness)

- **Concurrent renders into the same output directory no longer collide.** The segment temp dir was a fixed `.parallel-temp` name, so two simultaneous renders overwrote each other's segments and deleted each other's temp dir. Each render now gets a random-suffixed temp dir, and stale dirs left by hard-killed renders are swept once they are over a day old.
- **`mergeAudio` now maps streams explicitly.** Without `-map`, ffmpeg's default stream selection picks the audio track with the most channels across ALL inputs, so merging new audio into a video that already had audio could silently keep the old track. The new track always wins now (covered by an e2e test that fails against 1.3.2).
- **`dashboard: false` renders no longer scribble on the terminal.** The progress tracker's stop path redrew worker bars with cursor-up escapes even when the ticker never started, overwriting unrelated console output in library use. It also no longer writes `preview/*.json` files nobody serves.
- **A corrupted checkpoint file no longer crashes the render.** `loadCheckpoint` skips unparseable files and falls back to the next-nearest checkpoint, or to a full fast-forward.
- **CLI flag edge cases**: `--seed=0` is honored instead of silently becoming 42, `--duration=2.5` keeps its fraction instead of truncating to 2, and `--output` with no value falls back to the default instead of crashing.

### Performance

- **Example worker frame generation is 3.1x faster** (13.1ms to 4.2ms per 1080p frame, measured single-threaded). The background and progress bar are painted with native `Uint32Array.fill` span writes instead of 4 byte writes per pixel, and the per-bar sine term is hoisted out of the row loop. Output is byte-identical to 1.3.x (verified with `framemd5`), so seeded renders reproduce exactly across versions. Wall-clock gains depend on your bottleneck: when all cores are saturated by x264 encoding, generation speed is not the limit; with fewer workers or hardware encoders it is.
- **The ffmpeg availability check is memoized per process.** A single render invoked `ffmpeg -version` up to four times (renderer preflight, cache validation, cache save, CLI banner) at 100-300ms per spawn on Windows.

### Added

- **CLI dashboard flags** on `render` and `benchmark`: `--no-dashboard`, `--no-open`, `--port=N`, and `--linger-ms=N` (0 exits immediately after the render).
- **`benchmark` accepts `--workers=N`** (previously ignored).
- **`colorGrade` gains `keepAudio`** (default false, matching the old strip-audio behavior): stream-copies the input's audio track through the grade.
- **MCP `render_video` gains `max_workers`, `dashboard_port`, and `linger_ms`; `color_grade` gains `crf` and `keep_audio`.** All optional; existing calls are unaffected. `detect_gpu` and `system_info` now carry `readOnlyHint` annotations.
- **`renderParallel` resolves with `avgFps`** alongside `outputPath`, `elapsed`, and `totalFrames`.
- **Example worker accepts `workerData.codecArgs`** to override the segment encoder args (the default is unchanged: `libx264 -preset fast -crf 20`).
- **`mergeAudio` and `colorGrade` validate their path arguments** and fail with a clear message before spawning ffmpeg.
- **MCP registry metadata**: `mcpName` in package.json, a `server.json` manifest, `glama.json`, and a GitHub Actions workflow that publishes to the official MCP Registry on version tags.

### Meta

- **New end-to-end suite (`npm run test:e2e`, included in `npm test`)**: real parallel renders probed with ffprobe (codec, dimensions, exact frame count), same-seed determinism via `framemd5`, stream-copy concat, color grade presets, the audio-replacement case, keep-audio and strip-audio grades, CLI invocations, and the stale temp-dir sweep. Skips cleanly when ffmpeg is not installed.
- Dashboard page: worker cards build in one DOM write, HTML is served with `Cache-Control: no-cache` so package updates are not shadowed by a stale browser cache, and the tab has a favicon instead of a 404.
- 49 tests grew to 81 (57 smoke, 8 MCP, 16 e2e).

## [1.3.2] - 2026-05-28

Documentation only.

- Removed two dead `claude.ai/claude-code` links from the README (they returned 404). Functional references to Claude Code and Claude Desktop as MCP clients are unchanged.
- De-versioned the README changelog pointer so it no longer goes stale on each release.

## [1.3.1] - 2026-05-28

Documentation only. No code changes; the published API is identical to 1.3.0.

- README is now a complete standalone reference for both human and agent use. Added: the full worker contract (every `workerData` field plus the worker-to-parent message protocol), a Post-processing API section (`colorGrade`, `mergeAudio`, `concatSegments` signatures), a Checkpoints example for long renders, the `renderParallel` return shape, the `FFMPEG_RENDER_PRO_DEBUG` env var, a note that MCP tool schemas are introspectable at runtime, and a "What's new" summary.

## [1.3.0] - 2026-05-28

An Opus 4.8 review pass: correctness, robustness, and developer experience.
Fully backward-compatible. No worker scripts or MCP integrations need changes.

### Fixed (Correctness)

- **Phantom worker count on small renders.** `ceil()` frame chunking could leave trailing workers with zero frames (for example, 10 frames across 8 requested workers spawns only 5). The console banner, progress tracker, and dashboard were still initialized with the requested count, leaving idle "Waiting" cards and a misleading "N workers" line. The renderer now derives the true worker count from the actual chunk size via a new `planWorkers()` helper.
- **Odd dimensions failed deep inside a worker.** The pipeline encodes `yuv420p`, which requires even width and height. Passing an odd dimension (for example, `1921x1080`) produced a cryptic `height not divisible by 2` error from ffmpeg. `renderParallel` now rejects odd dimensions up front with a clear message and a suggested even resolution.
- **`renderParallel` now validates `outputPath`.** A missing or non-string `outputPath` previously threw an opaque `path.resolve` error; it now fails with a clear message.
- **Dashboard server leaked its port-scan error listener.** The retry handler registered during port selection was never removed on success, so a later runtime error could re-enter the listen loop on an already-bound socket. It is now removed once listening succeeds.
- **`getCodecArgs` covers every HEVC encoder.** `hevc_videotoolbox`, `hevc_amf`, `hevc_vaapi`, and `hevc_qsv` previously fell through to the libx264 argument path (which those encoders reject). Each now returns correct arguments and tags `hvc1`.

### Added

- **`dashboardLingerMs` option on `renderParallel`** (default 30000). The post-render dashboard linger held the event loop open, so library callers saw `await renderParallel(...)` block for 30 seconds after it resolved. Pass `0` to return immediately; the CLI keeps the default so users still see the final state.
- **`maxWorkers` option on `renderParallel`** plus a `--max-workers` CLI flag, to cap the auto worker count without hardcoding `workerCount`.
- **`version` command** (`ffmpeg-render-pro version`, `--version`, `-v`) prints the installed package version without requiring ffmpeg.
- **`dashboard` and `auto_open` parameters on the MCP `render_video` tool**, so headless or server deployments can disable the browser auto-open.

### Robustness

- **`concatSegments` validates its inputs.** It now rejects with a clear, enumerated error when any segment is missing or zero bytes, instead of producing a cryptic ffmpeg failure or a silently truncated output.
- **The example worker handles ffmpeg spawn errors.** `examples/basic-worker.js` forwards a structured error message instead of crashing on an unhandled `error` event.

### Meta

- **`npm test` now runs both the smoke suite and the MCP stdio handshake.** It previously ran only the smoke suite despite the README claiming MCP coverage. Added `test:smoke` and `test:mcp` scripts and a `prepublishOnly` hook that runs the full suite before publish.
- Added smoke tests for `planWorkers`, odd-dimension rejection, missing-output rejection, empty-segment rejection, and HEVC codec arguments (39 to 49 tests).
- Removed em-dashes from all user-facing output (README, CHANGELOG, CLI, dashboard) for consistent project style.

---

## [1.2.0] - 2026-04-18

A comprehensive hardening pass: correctness, security, and performance.
API is fully backward-compatible; no worker scripts or MCP integrations need changes.

### Fixed (Critical)

- **Dashboard no longer crashes at render completion.** `overallPct` was declared `const` and reassigned on completion, throwing `TypeError: Assignment to constant variable` and breaking the final state render.
- **Hardened the dashboard static-file server against path traversal.** Requests are now URL-decoded, null-byte-filtered, and resolved via `path.relative` before serving; percent-encoded `../` sequences and Windows-case tricks are rejected.
- **Removed shell interpolation from the browser launcher.** The cross-platform `open` helper now uses `spawn` with an argv array instead of `exec` with a template string; no more shell metacharacter exposure.

### Fixed (Correctness)

- `writeFrame` in the `createEncoder` helper now surfaces stdin/stream errors instead of hanging on a never-resolved Promise.
- `createEncoder().finish()` no longer hangs if ffmpeg already closed before it was called; it resolves/rejects with the captured exit code.
- `SIGINT`/`SIGTERM` handlers are now scoped to each `renderParallel` call and removed on completion; no handler accumulation across repeated renders.
- MCP server advertises the real package version (read from `package.json`) instead of a hardcoded string.
- Worker fast-forward state is reported via a structured `{ type: 'fast-forward-start' }` message; the old substring-matched `log` message is still accepted for backward compatibility.
- Temp-dir cleanup uses `fs.rmSync({recursive, force})`, which handles locked files on Windows.
- Concat list file is now written to `os.tmpdir()` with a random suffix, avoiding collisions when multiple concats target the same output name.
- Stricter input validation on `fps`, `duration`, and `dashboardPort`: rejects non-finite numbers and out-of-range values with clear errors.
- Workers that exit without sending a `done` message no longer hang the render promise.

### Performance

- Dashboard polls all worker JSONs **in parallel** per tick (was sequential, `N x RTT`).
- `ffmpeg -encoders` is now called once per `detectGPU` run, not once per candidate encoder (~5x fewer subprocess spawns on probe).
- `basic-worker` precomputes per-bar colors once per frame: roughly 25% faster frame generation at 1080p.
- `writeFrame` skips Promise allocation when there's no backpressure.
- `ProgressTracker` writes `global.json` once per tick (was twice).
- Capped per-subprocess stderr buffer at 8KB: no more unbounded string growth on long renders.

### Security

- Dashboard HTTP server now binds to `127.0.0.1` explicitly (never reachable off-host).
- Added a tight **Content-Security-Policy** header to all dashboard responses.
- `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer` on every response.
- CORS: same-origin only, not wildcard. Localhost-to-localhost XHRs still work.
- Documented MCP server's filesystem-access posture (see README).

### Meta

- Added `CHANGELOG.md` (this file).
- Added smoke-test suite (`npm test` / `test/smoke.js`) plus MCP stdio smoke test (`test/mcp-smoke.js`).
- Loose-pinned runtime deps so users pick up patch releases automatically.
- Cleaned stale `preview/*.json` files from the repo.
- Fixed placeholder README badge links.
- Added `ffmpeg-render-pro-mcp` as an additional bin alias so the MCP invocation matches the README (the existing `ffmpeg-render-mcp` alias still works, no breakage).
- Tightened Quick Start: `npm install -g ffmpeg-render-pro` is now the primary install route, with CLI examples using the installed binaries.
- Corrected MCP install snippets in the README (`npx --package=ffmpeg-render-pro ffmpeg-render-pro-mcp`; the old `npx -y ffmpeg-render-pro-mcp` was never a valid invocation).

---

## [1.1.1] - 2026-04-03

- Dashboard bugfixes (completion detection, progress calc).

## [1.1.0] - 2026-04-03

- Added MCP server with 6 tools: `detect_gpu`, `system_info`, `render_video`, `color_grade`, `merge_audio`, `concat_videos`.

## [1.0.x] - 2026-04-03

- Initial public release.
- Parallel rendering with N worker threads and stream-copy concat.
- Cross-platform GPU detection (NVENC, VideoToolbox, AMF, VA-API, QSV).
- Live dashboard with per-worker progress, FPS chart, ETA.
- Checkpoint system for long renders.
- Color grading presets and audio merge helpers.
