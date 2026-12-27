# Deterministic 60 fps frames

Screen recordings of a loaded machine drop frames, so a motion check can flake or miss a 160 ms fade entirely.
`lib/beginframe.mjs` steps a page one 60 Hz frame at a time on a virtual clock instead of recording it, so a fade of
160 ms is always about ten distinct frames, whatever else the machine is doing.

Use it for per-frame checks (does this animate, how many frames does it take, does something flash) and as the capture
step for the critic. For flows and the filmstrip, see the [README](../README.md).

## How it works

Chrome's headless shell runs with `--enable-begin-frame-control`, so nothing renders until you ask. Each `frame()`:

1. gives the page a virtual-time budget of 1000/60 ms (`Emulation.setVirtualTimePolicy`), so timers, CSS transitions and
   `requestAnimationFrame` move exactly one frame and then pause;
2. reads `document.documentElement.getAnimations()`, which flushes style. Without this the screenshot shows the
   previous style state, and a fade comes out as one repeated frame;
3. calls `HeadlessExperimental.beginFrame` with a screenshot request, so the pixels are this frame's.

`frameTimeTicks` must keep up with the page's own clock, or an animation stands at `currentTime` 0, "running", until the frames catch up. The clock starts again, at the real time, when a navigation gets a new process: to another site, or to a page that sends `Cross-Origin-Opener-Policy` and `Cross-Origin-Embedder-Policy`. The frames so far have taken more real time than they count, so they're behind it. Animations then stall while the page has a `requestAnimationFrame` pending, because its document timeline takes only the frames' time. `Emulation.setVirtualTimePolicy` answers with the clock's start (`virtualTimeTicksBase`), and `frame()` moves up to it. If `document.timeline.currentTime` doesn't move between frames, this is the cause.

A page that holds a stream open (server-sent events, like Tandem's window) never finishes the default
"wait for pending fetches" step, so `frame()` stalls. Launch with `policy: "advance"` and sleep a few real milliseconds
after each frame so responses can arrive; animation timing stays on the virtual clock.

```js
import { launch } from "./lib/beginframe.mjs"  // not a package export yet; import it by path;

const page = await launch({ bin: process.env.FLOW_REVIEW_HEADLESS_SHELL, width: 1440, height: 900 });
await page.goto("http://127.0.0.1:4173/");
await page.eval(`document.querySelector("[data-place]").click(); 0`);
await page.record(30, (jpeg, i) => fs.writeFileSync(`frames/${String(i).padStart(4, "0")}.jpg`, jpeg));
await page.close();
```

Input (`click`, `wheel`, `type`, `key`) is raw CDP, so find elements with `eval` and coordinates, not Playwright locators.
Frame folders go straight to the critic.

## Where it runs

Linux only. BeginFrameControl is not supported on macOS ("BeginFrameControl is not supported on MacOS yet"), and
Playwright's own Chromium cannot drive it (`beginFrame` hangs). Run it in a container, which also keeps the laptop's
load out of the result:

```sh
docker run --rm -v "$PWD:/work" -w /work \
  -e FLOW_REVIEW_HEADLESS_SHELL=/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-linux-arm64/chrome-headless-shell \
  mcr.microsoft.com/playwright:v1.64.1-noble node --test test/beginframe.test.mjs
```

Match the chromium revision to the image (`ls /ms-playwright`); on x64 the folder ends `-linux`. With colima, mount a
directory under `$HOME`.

## Check it works

`test/beginframe.test.mjs` runs in CI on Linux, with Playwright's headless shell, and is skipped wherever `FLOW_REVIEW_HEADLESS_SHELL` isn't set. It plays a 160 ms opacity fade and expects about ten distinct frames, and checks that an animation started by a click moves on the next frame whichever process the page gets. If every frame hashes the same, the style flush in step 2 is missing.

## Checks on the painted frames

`lib/frame-checks.mjs` reads the JPEGs a recording writes, so it sees what was painted, not what the DOM holds.
`blankRuns(frames, rect)` finds runs of two or more frames in which the pane at `rect` is near-uniform (99.5% of its
pixels within 6 per channel of its commonest colour), the blank pane a Place switch shows when the new view has no
skeleton. A lone spinner doesn't stop a pane counting as blank. A run the pane's content surrounds is a flash of blank
and fails; one touching the start or end of the recording carries `open` for the caller to judge.

```sh
node lib/frame-checks.mjs <frames-dir> <x,y,width,height> [--min-run n] [--fps n]   # one JSON line per run; exit 1 on a flash
```

Run it on the frames of each journey step that switches a view, with `--fps` the rate the frames were taken at (60 by default), and the pane's rectangle read from the DOM when the
step starts. It takes milliseconds per recording.

## Checks on an in-page sampler

`startSampler(page, { region, skeleton })` records, once per frame after paint, `{ t, skel, anim, text }`: `t` in ms, `skel` the skeleton rows in `region` (default the body), `anim` the running animations as `"property:ms"` strings. `await sampler.stop()` returns the samples. The checks read them with no pictures and return `Finding`s (a passing entry when nothing fails):

| Check | Fails when | Default |
|---|---|---|
| `skeletonDwell(samples, { maxMs })` | skeleton rows stay on screen longer than `maxMs` | 400 ms |
| `motionSpan(samples, { maxMs, reducedMotion })` | an animation runs without a pause longer than `maxMs`; with `reducedMotion` the limit is 100 ms, so a looping pulse or spinner fails | 400 ms (100 ms reduced) |
| `settleTime(samples, { budgetMs })` | the page is still showing a skeleton or animating at the last sample ("never settled"), or settled after `budgetMs`; use it on boot | 2000 ms |
| `stalls(samples, { maxMs })` | two samples are more than `maxMs` apart, so the main thread was blocked (a freeze, the web side of a beach ball) | 250 ms |

A run's length includes its last frame, so one stalled frame reads as one frame, not 0 ms.

```js
import { startSampler, sampleChecks } from '@ourostack/flow-review';
const sampler = await startSampler(page, { region: '[data-chat-view]' });
await page.getByRole('radio', { name: 'Chat' }).click();
await page.waitForTimeout(1500);
const findings = sampleChecks(await sampler.stop(), { reducedMotion: false });
```

`sampleChecks` runs all four; pass `{ skeletonDwell: { maxMs }, motionSpan: {...}, settleTime: {...}, stalls: {...} }` to tune them.

### In a flow

`"checks": { "sampling": {} }` samples every frame of every step, waiting included, and emits the four checks per step as findings (`step` set, so each lands on the step that stalled). Tune with `"sampling": { "region": "[data-chat-view]", "skeleton": "...", "skeletonDwell": { "maxMs": 400 }, "motionSpan": {...}, "settleTime": {...}, "stalls": {...} }`. It is off unless `sampling` is configured; `--only` and `--skip` accept `sampling`. A step with a `reducedMotion` cell uses the reduced limit.

The native beach ball and window buttons during boot need a native timing check; `settleTime` and `stalls` cover the page's own share.
