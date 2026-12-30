import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { deflateSync } from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from 'playwright';
import { launchBrowser } from '../lib/browser.mjs';
import { PAGE_SCRIPT } from '../lib/checks.mjs';
import { launchOptionsFor } from '../lib/engines.mjs';
import { analyzeFilmstrip, blankPicture, clockAhead, observe, captureTransition, likerNext, longestSampleGap, missedIntervalNotices, newestPage, pageShown, pairLateScreencastFrame, pairScreencastGeometry, phaseForScreencastFrame, sameClock, settleMissedIntervals, showsPaint, surestAnchors, takeSample, timeUnpairedSamples, waitForFilmstripSlot } from '../lib/filmstrip.mjs';
import { validate } from '../lib/schema.mjs';
import { debuggingPort } from './fixtures/filmstrip/debugging-port.mjs';
import { sayWhatItWaitsFor } from './helpers.mjs';
import { settle } from '../lib/web.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = path.join(root, 'test/fixtures/filmstrip');
const scratch = path.join(root, '.scratch/test-filmstrip');
const cdpScratch = path.join(root, '.scratch/test-filmstrip-cdp');
const incompleteScratch = path.join(root, '.scratch/test-filmstrip-incomplete');
const frameRateScratch = path.join(root, '.scratch/test-filmstrip-frame-rate');

async function inspectEvidenceImage(file, box) {
  const engine = process.env.FLOW_REVIEW_ENGINE === 'webkit' ? 'webkit' : 'chromium';
  const browser = await launchBrowser(engine === 'webkit' ? webkit : chromium, launchOptionsFor(engine));
  try {
    const page = await browser.newPage();
    const extension = path.extname(file) === '.webp' ? 'webp' : 'png';
    const src = `data:image/${extension};base64,${fs.readFileSync(file).toString('base64')}`;
    return await page.evaluate(async ({ src, box }) => {
      const image = new Image();
      image.src = src;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
      let opaquePixels = 0;
      let redPixels = 0;
      const isRed = (offset) => pixels[offset] > 200 && pixels[offset + 1] < 80 && pixels[offset + 2] < 80 && pixels[offset + 3] > 0;
      for (let offset = 0; offset < pixels.length; offset += 4) {
        if (pixels[offset + 3] > 0) opaquePixels++;
        if (isRed(offset)) redPixels++;
      }
      const cropX = Math.max(0, Math.floor(box.x - 24));
      const cropY = Math.max(0, Math.floor(box.y - 24));
      const targetX = Math.round(box.x - cropX + box.width / 2);
      const targetY = Math.round(box.y - cropY);
      let redAtExpectedTop = false;
      for (let y = Math.max(0, targetY - 3); y < Math.min(canvas.height, targetY + 4); y++) {
        for (let x = Math.max(0, targetX - 4); x < Math.min(canvas.width, targetX + 5); x++) {
          if (isRed((y * canvas.width + x) * 4)) redAtExpectedTop = true;
        }
      }
      return { width: canvas.width, height: canvas.height, opaquePixels, redPixels, redAtExpectedTop };
    }, { src, box });
  } finally {
    await browser.close();
  }
}

function traceFilmstrip(strip) {
  if (!strip) return 'no filmstrip';
  const timing = (sample) => sample
    ? `${sample.startMs}..${sample.endMs} ms (estimated ${sample.estimatedAtMs} ms)`
    : 'none';
  const shown = (geometry) => (geometry?.elements ?? [])
    .filter((element) => ['#busy-indicator', '#content', '#readable', '#flicker-content', '#delayed'].includes(element.selector))
    .map(({ selector, visible, opacity, rect }) => `${selector} visible=${visible} opacity=${opacity?.toFixed?.(2)} rect=${JSON.stringify(rect)}`)
    .join(' ');
  return [
    `step=${strip.step} method=${strip.captureMethod} effectiveIntervalMs=${strip.effectiveIntervalMs} transitionWindowMs=${strip.transitionWindowMs} truncated=${strip.truncated} complete=${strip.complete} contactSheet=${strip.contactSheet}`,
    `errors=${JSON.stringify(strip.errors)} notices=${JSON.stringify(strip.notices)}`,
    ...strip.frames.map((frame) => `frame ${frame.index} ${frame.phase} window=${frame.windowName} scheduled=${frame.scheduledMs} ms screenshot=${timing(frame.sampleTiming?.image)} geometry=${timing(frame.sampleTiming?.geometry)} page=${frame.pageTimeMs} ms ${shown(frame.geometry)}`),
    ...strip.settleGeometry.map((sample) => `settle window=${sample.windowName} at=${sample.atMs} ms geometry=${timing(sample.sampleTiming)} page=${sample.pageTimeMs} ms ${shown(sample.geometry)}`),
    ...strip.endpoints.map((sample) => `endpoint window=${sample.windowName} at=${sample.atMs} ms geometry=${timing(sample.sampleTiming)} page=${sample.pageTimeMs} ms ${shown(sample.geometry)}`),
  ].join('\n');
}

test('an early timer wake cannot move the scheduled filmstrip slot backwards', async () => {
  let now = 0;
  const delays = [];
  const delay = async (ms) => {
    delays.push(ms);
    now += delays.length === 1 ? ms - 0.5 : ms;
  };
  const first = await waitForFilmstripSlot(0, 1, 100, () => now, delay);
  assert.deepEqual(first, { at: 100, slot: 1, missed: 0 });
  assert.deepEqual(delays, [100, 0.5], 'the early wake waits for the actual deadline');
  const oldFirstSlot = Math.floor(99.5 / 100);
  assert.equal(Math.floor(209.5 / 100) - (oldFirstSlot + 1), 1,
    'the old ordering counted a false missed interval after the early wake');

  // This sample straddles the next deadline. Slot 1 was captured, so slot 2 is not missed.
  now += 110;
  const second = await waitForFilmstripSlot(0, first.slot + 1, 100, () => now, delay);
  assert.deepEqual(second, { at: 210, slot: 2, missed: 0 });
  now = 410;
  const late = await waitForFilmstripSlot(0, second.slot + 1, 100, () => now, delay);
  assert.deepEqual(late, { at: 410, slot: 4, missed: 1 }, 'a genuinely missed slot is still reported');

  const fractionalStart = 123.456;
  const fractional = await waitForFilmstripSlot(fractionalStart, 1, 100, () => fractionalStart + 100,
    async () => assert.fail('an already due fractional deadline must not sleep'));
  assert.equal(fractional.slot, 1, 'floating-point subtraction cannot move a due slot backwards');
});

test('a queued screencast frame keeps its capture phase when delivered after the action settles', () => {
  const timing = { firstTimestamp: 10, firstReceivedAt: 1000, actionDoneAt: 1100 };
  const deliveredAt = 1200;
  assert.ok(deliveredAt > timing.actionDoneAt, 'the protocol event is handled after action completion');
  assert.equal(phaseForScreencastFrame({ ...timing, timestamp: 10.05 }), 'transition',
    'a transition frame delivered late is not reordered into post-settle');
  assert.equal(phaseForScreencastFrame({ ...timing, timestamp: 10.15 }), 'post-settle',
    'frames captured after action completion remain post-settle');
});

test('real missed intervals and transition timeouts remain incomplete', () => {
  const recording = JSON.parse(fs.readFileSync(path.join(fixture, 'recorded.json'), 'utf8'));
  const strip = recording.cases[0].strip;
  for (const error of ['1 scheduled frame interval missed', 'transition sampling stopped at 3000 ms before the transition settled']) {
    const findings = analyzeFilmstrip({ ...strip, complete: false, errors: [error], truncated: error.startsWith('transition') });
    const capture = findings.find((finding) => finding.detector === 'capture');
    assert.equal(capture.incomplete, true);
    assert.equal(capture.pass, false);
    assert.equal(capture.measured, error);
    assert.ok(findings.filter((finding) => finding.pass).every((finding) => !finding.incomplete));
  }
});

test('an interval without a screenshot counts as captured only when every window it sampled has geometry in it', () => {
  const samples = [
    { window: 0, atMs: 250 }, { window: 1, atMs: 260 },
    { window: 0, atMs: 420 },
    { window: 0, atMs: 600 }, { window: 1, atMs: 799 },
  ];
  assert.deepEqual(settleMissedIntervals([
    { fromMs: 200, toMs: 400, windows: [0, 1] },
    { fromMs: 400, toMs: 600, windows: [0, 1] },
    { fromMs: 600, toMs: 800, windows: [0, 1] },
    { fromMs: 800, toMs: 1000, windows: [0] },
  ], samples), {
    missed: 2,
    sampleOnly: 2,
    missedIntervals: [
      { fromMs: 400, toMs: 600, windows: [1] },
      { fromMs: 800, toMs: 1000, windows: [0] },
    ],
  },
  'the second interval has no sample from window 1, and nothing was sampled in the last');
  assert.deepEqual(settleMissedIntervals([], samples), { missed: 0, sampleOnly: 0, missedIntervals: [] });
  const intervals = [
    { fromMs: 100, toMs: 200, windows: [0, 1] },
    { fromMs: 200, toMs: 300, windows: [1, 0] },
    { fromMs: 300, toMs: 400, windows: [0, 1] },
    { fromMs: 400, toMs: 500, windows: [0] },
    { fromMs: 600, toMs: 700, windows: [0] },
  ];
  const timed = [{ window: 0, atMs: 50 }, { window: 1, atMs: 300 }, { window: 0, atMs: 700 }];
  const settled = settleMissedIntervals(intervals, timed);
  assert.equal(settled.missed, 5);
  assert.deepEqual(missedIntervalNotices(settled.missedIntervals, timed, new Map([[0, 'main'], [1, 'popup']])), [
    'scheduled frame intervals [100, 300) ms missed (2 intervals); main: no sample; nearest before 50 ms, after 700 ms; popup: no sample; nearest before none, after 300 ms',
    'scheduled frame intervals [300, 500) ms missed (2 intervals); main: no sample; nearest before 50 ms, after 700 ms',
    'scheduled frame interval [600, 700) ms missed; main: no sample; nearest before 50 ms, after 700 ms',
  ]);
  const longStall = settleMissedIntervals(Array.from({ length: 10 }, (_, i) => ({
    fromMs: i * 100, toMs: (i + 1) * 100, windows: [0],
  })), []);
  assert.equal(longStall.missed, 10);
  assert.deepEqual(missedIntervalNotices(longStall.missedIntervals, [], new Map()), [
    'scheduled frame intervals [0, 1000) ms missed (10 intervals); window-1: no sample; nearest before none, after none',
  ]);
});

test('a filmstrip trace includes fixture elements beyond the first twenty', () => {
  const selectors = ['#busy-indicator', '#content', '#readable', '#flicker-content', '#delayed'];
  const elements = [...Array.from({ length: 20 }, (_, i) => ({ selector: `#other-${i}` })), ...selectors.map((selector) => ({ selector }))];
  const trace = traceFilmstrip({ frames: [{ geometry: { elements } }], settleGeometry: [], endpoints: [] });
  for (const selector of selectors) assert.ok(trace.includes(`${selector} visible=`), trace);
  assert.ok(!trace.includes('#other-'), trace);
});

test('a read that a held page kept waiting does not make the hold count as captured', () => {
  // Slots of 100 ms. The page held its main thread from 110 to 410 ms, and a read asked for at 110 was answered at 410:
  // timed at 260, the middle of its wait, 150 ms before the page took it.
  const held = { window: 0, documentId: 'a', atMs: 260, pageTimeMs: 1410, uncertaintyMs: 150 };
  const anchors = [{ window: 0, documentId: 'a', atMs: 50, pageTimeMs: 1050, uncertaintyMs: 2 }, held, { window: 1, documentId: 'a', atMs: 60, pageTimeMs: 90, uncertaintyMs: 200 }];
  const samples = [1100, 1410, 1426, 1460, 1500].map((at) => ({ window: 0, at, geometry: { documentId: 'a' } }));
  const slots = [{ fromMs: 200, toMs: 300, windows: [0] }, { fromMs: 300, toMs: 400, windows: [0] }];
  assert.deepEqual(settleMissedIntervals(slots, timeUnpairedSamples(samples, surestAnchors(anchors), null)), {
    missed: 2, sampleOnly: 0,
    missedIntervals: [
      { fromMs: 200, toMs: 300, windows: [0] },
      { fromMs: 300, toMs: 400, windows: [0] },
    ],
  });
  assert.deepEqual(surestAnchors(anchors).map((a) => [a.window, a.atMs]), [[0, 50], [1, 60]], 'each window keeps its own, however unsure');
});

const pageNamed = (name, color) => `data:text/html,${encodeURIComponent(`<title>${name}</title><body style="background:${color}"><main><h1>${name}</h1></main>`)}`;

/**
 * Makes the page navigate to each of `urls` in turn, once during each capture, and keeps every picture taken with the
 * address it was taken of. `when` says how the navigation falls:
 * - 'during the read': after the picture, while the geometry is being read. A read that waits in the page stands in for
 *   a slow one, so the navigation really ends it.
 * - 'before the picture': once the geometry is in.
 * - 'before the read': after the picture, and the geometry is read once the next page is up.
 */
function navigateDuringCaptures(page, urls, when) {
  const pictures = [];
  const evaluate = page.evaluate.bind(page);
  const screenshot = page.screenshot.bind(page);
  let next;
  let read;
  let asked;
  let reading = new Promise((resolve) => { asked = resolve; });
  // The last navigation: a capture that isn't meant to meet one waits until its page has loaded.
  let opening = Promise.resolve();
  let open;
  let opened = new Promise((resolve) => { open = resolve; });
  page.evaluate = (fn, arg) => {
    if (arg !== 'sample') return evaluate(fn, arg);
    if (!next) return opening.then(() => evaluate(fn, arg));
    if (when === 'before the read') read = opened.then(() => evaluate(fn, arg));
    else read = when === 'during the read' ? evaluate(() => new Promise(() => {})) : evaluate(fn, arg);
    asked();
    return read;
  };
  page.screenshot = async (options) => {
    const url = next = urls.shift();
    const take = async () => { const bytes = await screenshot(options); pictures.push({ url: page.url(), bytes }); return bytes; };
    await opening;
    if (!url) return take();
    // The read is asked for just after the picture.
    await reading;
    reading = new Promise((resolve) => { asked = resolve; });
    if (when === 'before the picture') {
      await read;
      await page.goto(url);
      return take();
    }
    const bytes = await take();
    const done = open;
    opened = new Promise((resolve) => { open = resolve; });
    opening = page.goto(url).then(done);
    // A page that closes first is told of by the capture that waits for it.
    opening.catch(() => {});
    return bytes;
  };
  return pictures;
}

for (const when of ['during the read', 'before the picture', 'before the read']) {
  test(`a frame shows one page when another opens ${when} of it`, { timeout: 60_000 }, async () => {
    const engine = process.env.FLOW_REVIEW_ENGINE === 'webkit' ? 'webkit' : 'chromium';
    const browser = await launchBrowser(engine === 'webkit' ? webkit : chromium, launchOptionsFor(engine));
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-review-navigates-'));
    try {
      const [first, second, third, fourth] = [['First', 'red'], ['Second', 'blue'], ['Third', 'green'], ['Fourth', 'black']].map((page) => pageNamed(...page));
      const open = async () => { const page = await browser.newPage(); await page.context().addInitScript(PAGE_SCRIPT); await page.goto(first); return page; };
      const sample = async (page) => {
        const frames = [];
        const errors = [];
        for (const scheduledMs of [0, 200]) await takeSample({ page, outDir, baseAt: performance.now(), scheduledMs, phase: 'transition', windowIndex: 0, windowName: 'window-1', frames, errors });
        return { frames, errors };
      };
      const page = await open();
      // The frame's picture, and the page its geometry names.
      const shown = (pictures, frame) => ({
        url: frame.url,
        picture: pictures.find(({ bytes }) => bytes.equals(fs.readFileSync(path.join(outDir, frame.image))))?.url,
        geometry: frame.geometry?.elements.some((e) => e.label === 'Second'),
      });
      const pictures = navigateDuringCaptures(page, [second], when);
      const { frames, errors } = await sample(page);
      assert.deepEqual(errors, []);
      assert.deepEqual(frames.map((frame) => frame.index), [0, 1]);
      assert.deepEqual(frames.map((frame) => shown(pictures, frame)), [0, 1].map(() => ({ url: second, picture: second, geometry: true })));
      assert.equal(pictures.length, 3, 'only the frame the navigation cut into is taken again');

      // One that opens another page every time it is captured is said to, and keeps no geometry that could be another page's.
      const restless = await open();
      navigateDuringCaptures(restless, [second, third, fourth], when);
      const never = await sample(restless);
      assert.equal(never.errors.length, 1, JSON.stringify(never.errors));
      assert.match(never.errors[0], when === 'during the read' ? /^frame 0 .*geometry: .*navigation/ : /^frame 0 .*geometry: another page opened .*3 times in a row/);
      assert.deepEqual(never.frames.map((frame) => !!frame.geometry), [false, true]);
    } finally {
      await browser.close();
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });
}

for (const [closes, when] of [['while its frame is taken', 'before the picture'], ['while its frame is taken again', 'during the read']]) {
  test(`a page that opens another and closes ${closes} keeps its picture, without another page's geometry`, { timeout: 60_000 }, async () => {
    const engine = process.env.FLOW_REVIEW_ENGINE === 'webkit' ? 'webkit' : 'chromium';
    const browser = await launchBrowser(engine === 'webkit' ? webkit : chromium, launchOptionsFor(engine));
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-review-closes-'));
    try {
      const page = await browser.newPage();
      const [first, second] = [pageNamed('First', 'red'), pageNamed('Second', 'blue')];
      await page.goto(first);
      const pictures = navigateDuringCaptures(page, [second], when);
      const screenshot = page.screenshot;
      page.screenshot = async (options) => {
        if (pictures.length) await page.close();
        const bytes = await screenshot(options);
        if (when === 'before the picture') await page.close();
        return bytes;
      };
      const frames = [];
      const errors = [];
      await takeSample({ page, outDir, baseAt: performance.now(), scheduledMs: 0, phase: 'transition', windowIndex: 0, windowName: 'window-1', frames, errors });
      assert.equal(errors.length, 1, JSON.stringify(errors));
      assert.match(errors[0], when === 'during the read' ? /geometry: .*navigation/ : /navigated and closed before its frame could be checked/);
      assert.equal(frames.length, 1);
      assert.equal(frames[0].geometry, null);
      assert.equal(pictures.length, 1);
      assert.ok(pictures[0].bytes.equals(fs.readFileSync(path.join(outDir, frames[0].image))));
      assert.equal(frames[0].url, when === 'during the read' ? first : second, 'the address is the picture\'s');
    } finally {
      await browser.close();
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });
}

test('a read that is never answered ends when its page closes or crashes', { timeout: 60_000 }, async () => {
  const engine = process.env.FLOW_REVIEW_ENGINE === 'webkit' ? 'webkit' : 'chromium';
  const browser = await launchBrowser(engine === 'webkit' ? webkit : chromium, launchOptionsFor(engine));
  try {
    const page = await browser.newPage();
    page.evaluate = () => new Promise(() => {});
    const read = assert.rejects(observe(page), /the page closed before it could be read/);
    await page.close();
    await read;
    const crashes = await browser.newPage();
    crashes.evaluate = () => new Promise(() => {});
    const cut = assert.rejects(observe(crashes), /the page crashed before it could be read/);
    crashes.emit('crash', crashes);
    await cut;
  } finally {
    await browser.close();
  }
});

test('a move within the page during a capture does not take the frame again', { timeout: 60_000 }, async () => {
  const engine = process.env.FLOW_REVIEW_ENGINE === 'webkit' ? 'webkit' : 'chromium';
  const browser = await launchBrowser(engine === 'webkit' ? webkit : chromium, launchOptionsFor(engine));
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-review-moves-'));
  try {
    const page = await browser.newPage();
    const first = pageNamed('First', 'red');
    await page.goto(first);
    const frames = [];
    const errors = [];
    // The first frame too, which has none before it to be compared with.
    const pictures = navigateDuringCaptures(page, [`${first}#moved`, `${first}#again`], 'before the picture');
    for (const scheduledMs of [0, 200]) await takeSample({ page, outDir, baseAt: performance.now(), scheduledMs, phase: 'transition', windowIndex: 0, windowName: 'window-1', frames, errors });
    assert.deepEqual(errors, []);
    assert.equal(pictures.length, 2);
    assert.deepEqual(frames.map((frame) => frame.url), [`${first}#moved`, `${first}#again`]);
    assert.equal(frames[1].geometry.documentId, frames[0].geometry.documentId);
  } finally {
    await browser.close();
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('a navigation during a read adds no error of its own to the strip', { timeout: 60_000 }, async () => {
  const engine = process.env.FLOW_REVIEW_ENGINE === 'webkit' ? 'webkit' : 'chromium';
  const browser = await launchBrowser(engine === 'webkit' ? webkit : chromium, launchOptionsFor(engine));
  try {
    // The third read is the settle point's, which has no picture; the others are the first frame's and one mid-step.
    for (const cut of [1, 2, 3]) {
      const page = await browser.newPage();
      await page.context().addInitScript(PAGE_SCRIPT);
      await page.goto(pageNamed('First', 'red'));
      page.context().newCDPSession = async () => { throw new Error('CDP intentionally unavailable for interval-sampler test'); };
      const evaluate = page.evaluate.bind(page);
      let armed = cut === 1;
      let opened;
      const wasCut = new Promise((resolve) => { opened = resolve; });
      page.evaluate = (fn, arg) => {
        if (arg !== 'sample' || !armed) return evaluate(fn, arg);
        armed = false;
        const read = evaluate(() => new Promise(() => {}));
        void page.goto(pageNamed('Second', 'blue')).then(opened);
        return read;
      };
      const { record } = await captureTransition({
        page, browser, outDir: incompleteScratch, step: `cut-${cut}`, intervalMs: 300, observationMs: 300, maxWindowMs: 40_000,
        action: async () => {
          if (cut === 1) return;
          armed = true;
          if (cut === 2) await wasCut;
        },
      });
      await wasCut;
      // A slow machine can still skip a slot; what a cut read must not leave is its own error.
      assert.deepEqual(record.errors.filter((error) => !/interval/.test(error)), [], `read ${cut}`);
      assert.ok(record.frames.every((frame) => frame.geometry), `read ${cut}: every frame has geometry`);
      assert.ok(record.settleGeometry.length === 1 && record.endpoints.length === 1, `read ${cut}`);
      await page.close();
    }
  } finally {
    await browser.close();
    fs.rmSync(incompleteScratch, { recursive: true, force: true });
  }
});

test('the longest stretch without a geometry sample is measured per window', () => {
  assert.equal(longestSampleGap([]), null);
  const at = (window, documentId, pageTimeMs) => ({ window, documentId, pageTimeMs, atMs: pageTimeMs - 1000 });
  assert.deepEqual(longestSampleGap([
    at(0, 'a', 1100), at(1, 'a', 1120), at(0, 'a', 1150), at(1, 'a', 1300),
    at(0, 'a', 1260), at(0, 'a', 1200), at(0, 'b', 5000), at(0, 'b', 5050),
  ]), { window: 1, fromMs: 120, gapMs: 180 }, 'one window\'s samples do not fill another\'s gap, a new document has its own clock, and order does not matter');
  assert.deepEqual(longestSampleGap([at(0, 'a', 1000), at(0, 'a', 1400), at(0, 'a', 1450), at(0, 'a', 1600)], 300),
    { window: 0, fromMs: 0, gapMs: 400 }, 'a stretch that began before the action and ran into it counts');
  assert.deepEqual(longestSampleGap([at(0, 'a', 1000), at(0, 'a', 1400), at(0, 'a', 1450), at(0, 'a', 1600)], 500),
    { window: 0, fromMs: 450, gapMs: 150 }, 'one that ended before it does not');
});

/**
 * Makes one screenshot of the page stall during the action it returns, long enough to skip whole slots however slow the
 * machine is (#576). The sampler spaces its slots by what a capture cost before the action, so `stall(widest)` gets the
 * widest slot that cost allows, in ms, and stalls for a few of them. The action returns it too. It ends when the next
 * screenshot starts: by then the skipped slots are counted.
 */
function stallOneCapture(page, intervalMs, stall) {
  const screenshot = page.screenshot.bind(page);
  let warmAt = null;
  let captures = null;
  let widest;
  let nextCapture;
  const nextStarted = new Promise((resolve) => { nextCapture = resolve; });
  page.screenshot = async (options) => {
    if (captures !== null) {
      captures += 1;
      if (captures === 1) await stall(widest);
      else nextCapture();
    }
    const png = await screenshot(options);
    warmAt ??= performance.now();
    return png;
  };
  const measure = () => {
    // A first capture over the interval is timed again, wholly after `warmAt`, and the cheaper one counts; a first one
    // within the interval makes the slot two intervals at most. So this is never less than the slot.
    widest ??= Math.max(2 * intervalMs, Math.ceil(((performance.now() - warmAt) * 1.25) / intervalMs) * intervalMs);
  };
  const action = async () => {
    measure();
    captures = 0;
    let timer;
    const none = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no capture followed the stalled one (${captures} started, slots of ${widest} ms at most)`)), 30_000); });
    try { await Promise.race([nextStarted, none]); } finally { clearTimeout(timer); }
    return widest;
  };
  // For a step that does something else first: what that takes is no part of what a capture cost.
  action.measure = measure;
  return action;
}

/** Makes the page note the time of each frame it draws, in `window.__drawnAt`. */
const noteFrames = (page) => page.evaluate(() => {
  window.__drawnAt = [performance.now()];
  const note = () => { window.__drawnAt.push(performance.now()); requestAnimationFrame(note); };
  requestAnimationFrame(note);
});

/**
 * Waits until the page has drawn steadily for `ms`, with no two frames `gapMs` or more apart. A busy machine freezes the
 * page itself now and then (#1093), and a wait of fixed length could pass with hardly a frame drawn.
 */
const drawnSteadily = (page, ms, gapMs) => page.evaluate(({ ms, gapMs }) => new Promise((resolve, reject) => {
  const began = performance.now();
  let from = began;
  let last = began;
  const frame = () => {
    const now = performance.now();
    if (now - last >= gapMs) from = now;
    last = now;
    if (now - from >= ms) resolve();
    else if (now - began > 25_000) reject(new Error(`the page never drew steadily for ${ms} ms`));
    else requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}), { ms, gapMs });

/**
 * How many slots of `slotMs` can fall in the stretches, since `noteFrames`, where the page itself drew no frame for half
 * a slot or more.
 */
const slotsUndrawn = async (page, slotMs) => {
  const at = await page.evaluate(() => window.__drawnAt.concat(performance.now()));
  return at.slice(1).map((t, i) => t - at[i]).filter((gap) => gap >= slotMs / 2).reduce((n, gap) => n + Math.ceil(gap / slotMs), 0);
};

test('a screenshot that overruns its slot while the page draws is covered by its geometry samples, not missed', { timeout: 60_000 }, async () => {
  const engine = process.env.FLOW_REVIEW_ENGINE === 'webkit' ? 'webkit' : 'chromium';
  const browser = await launchBrowser(engine === 'webkit' ? webkit : chromium, launchOptionsFor(engine));
  try {
    const page = await browser.newPage();
    // A page that keeps drawing, so it runs animation frames throughout (an idle headless Chromium runs them only every
    // 100 ms or so).
    await page.setContent('<style>@keyframes turn { to { transform: rotate(1turn) } }</style><main><p>Visible content</p><i style="display: inline-block; animation: turn 1s linear infinite">.</i></main>');
    page.context().newCDPSession = async () => { throw new Error('CDP intentionally unavailable for interval-sampler test'); };
    // As a slow WebKit screenshot does (#587): one capture runs past its slot, but the page keeps drawing, so its
    // animation-frame sampler records geometry through the slots the screenshot missed. The sampler can skip frames to
    // keep its share of the main thread down, so a 300 ms interval leaves room for several samples.
    await noteFrames(page);
    const action = stallOneCapture(page, 300, (widest) => drawnSteadily(page, 2 * widest, 150));
    const covered = await captureTransition({
      page, browser, outDir: incompleteScratch, step: 'covered', action,
      intervalMs: 300, observationMs: 600, maxWindowMs: 40_000,
    });
    assert.equal(covered.transitionError, undefined);
    const { record } = covered;
    const undrawn = await slotsUndrawn(page, record.effectiveIntervalMs);
    assert.ok(record.missedIntervals <= undrawn, `${record.missedIntervals} missed, and the page drew nothing for ${undrawn} at most: ${JSON.stringify(record.errors)}; sampled every ${record.effectiveIntervalMs} ms, longest stretch without a sample ${record.longestSampleGapMs} ms`);
    assert.ok(record.sampleOnlyIntervals > 0, `sampled every ${record.effectiveIntervalMs} ms; the stalled slots should be counted as covered only by geometry samples`);
    assert.ok(record.notices.some((n) => n.includes(`${record.sampleOnlyIntervals} scheduled frame interval`) && /no screenshot/.test(n)),
      `the record says those intervals have no screenshot: ${JSON.stringify(record.notices)}`);
    assert.equal(record.complete, record.missedIntervals === 0, JSON.stringify(record.errors));
    assert.equal(covered.findings.some((finding) => finding.detector === 'capture' && finding.incomplete), !record.complete);
  } finally {
    await browser.close();
  }
});

test('a page opened during the step is sampled between screenshots too', { timeout: 60_000 }, async () => {
  const engine = process.env.FLOW_REVIEW_ENGINE === 'webkit' ? 'webkit' : 'chromium';
  const browser = await launchBrowser(engine === 'webkit' ? webkit : chromium, launchOptionsFor(engine));
  try {
    const page = await browser.newPage();
    // The page script gives each document its own id, as in a run: its samples are timed on its own clock.
    await page.context().addInitScript(PAGE_SCRIPT);
    await page.goto(`data:text/html,${encodeURIComponent('<main><p>First page</p></main>')}`);
    page.context().newCDPSession = async () => { throw new Error('CDP intentionally unavailable for interval-sampler test'); };
    const next = '<style>@keyframes turn { to { transform: rotate(1turn) } }</style><main><p>Second page</p><i style="display: inline-block; animation: turn 1s linear infinite">.</i></main>';
    // The sampler ran in the first page and went with it (#1093). A capture is slow only once the second is up, so the
    // slots it skips are all the second page's; a move within that page leaves its samples be.
    let opened = 0;
    const stalled = stallOneCapture(page, 300, async (widest) => {
      await drawnSteadily(page, 2 * widest, 150);
      await page.evaluate(() => { location.hash = 'moved'; });
      await drawnSteadily(page, 2 * widest, 150);
    });
    const { record, transitionError } = await captureTransition({
      page, browser, outDir: incompleteScratch, step: 'opened', intervalMs: 300, observationMs: 600, maxWindowMs: 60_000,
      action: async () => {
        stalled.measure();
        const from = performance.now();
        await page.goto(`data:text/html,${encodeURIComponent(next)}`);
        await noteFrames(page);
        opened = performance.now() - from;
        return stalled();
      },
    });
    assert.equal(transitionError, undefined);
    const slotMs = record.effectiveIntervalMs;
    const undrawn = await slotsUndrawn(page, slotMs);
    const said = `${JSON.stringify(record.errors)}; sampled every ${slotMs} ms, the page took ${Math.round(opened)} ms to open`;
    assert.ok(record.sampleOnlyIntervals >= 2, `${record.sampleOnlyIntervals} of the skipped slots are covered by the second page's samples; ${said}`);
    // Only the slots the page took to open in, or drew nothing in, can be missed.
    assert.ok(record.missedIntervals <= undrawn + Math.ceil(opened / slotMs), `${record.missedIntervals} missed; ${said}`);
    assert.ok(record.geometrySamples.some((s) => s.geometry.elements.some((e) => e.label?.includes('Second page'))), 'and the detectors get them');
  } finally {
    await browser.close();
  }
});

test('what a page shows between screenshots is judged though the step then leaves it', { timeout: 60_000 }, async () => {
  const engine = process.env.FLOW_REVIEW_ENGINE === 'webkit' ? 'webkit' : 'chromium';
  const browser = await launchBrowser(engine === 'webkit' ? webkit : chromium, launchOptionsFor(engine));
  const server = http.createServer((request, response) => {
    const name = request.url.slice(1);
    response.setHeader('content-type', 'text/html');
    response.end(name === 'Defect'
      ? fs.readFileSync(path.join(fixture, 'site/frame-rate.html'), 'utf8')
      : `<!doctype html><title>${name}</title><main><p>${name} page</p><svg><text y="20">Drawn</text></svg></main>`);
  }).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const page = await browser.newPage({ viewport: { width: 390, height: 240 }, deviceScaleFactor: 1 });
    await page.context().addInitScript(PAGE_SCRIPT);
    page.context().newCDPSession = async () => { throw new Error('CDP intentionally unavailable for interval-sampler test'); };
    // Each page is on another site than the one before, so the browser can move to another process between them.
    const url = (host, name) => `http://${host}:${server.address().port}/${name}`;
    // Twice on one page: a second step is told of its own pages, not the first's.
    for (const step of ['first', 'second']) {
      await page.goto(url('127.0.0.1', 'Defect'));
      const { record, findings, transitionError } = await captureTransition({
        // No screenshot is due before the last page is up.
        page, browser, outDir: incompleteScratch, step: `left-${step}`, intervalMs: 5000, observationMs: 100, maxWindowMs: 60_000,
        action: async () => {
          await page.evaluate(() => window.runTransition(true));
          await page.goto(url('localhost', 'Middle'));
          await page.waitForTimeout(500);
          await page.goto(url('127.0.0.1', 'Last'));
        },
      });
      assert.equal(transitionError, undefined);
      const texts = (sample) => sample.geometry.elements.map((element) => element.label).join(' ');
      const offGrid = findings.find((finding) => finding.detector === 'off-device-pixel-grid');
      assert.equal(offGrid?.pass, false, `${step}: the defect in the page that was left is found: ${JSON.stringify(offGrid)}, ${record.geometrySamples.length} samples`);
      assert.equal(offGrid.selector, '#pill');
      const middle = record.geometrySamples.filter((sample) => /Middle page/.test(texts(sample)));
      assert.ok(middle.length, `${step}: a page no screenshot was taken of is judged too`);
      const drawn = middle.flatMap((sample) => sample.geometry.elements).find((element) => element.label === 'Drawn');
      assert.ok(Number.isNaN(drawn?.layoutRect.x), `${step}: a value JSON has no word for comes through as it was: ${JSON.stringify(drawn)}`);
      const last = record.settleGeometry[0].atMs;
      assert.ok(middle.every((sample) => sample.atMs > 0 && sample.atMs <= last), `${step}: at the time it was up: ${middle.map((sample) => sample.atMs)} of ${last}`);
    }
  } finally {
    server.close();
    await browser.close();
    fs.rmSync(incompleteScratch, { recursive: true, force: true });
  }
});

test('a finding on a page no screenshot was taken of says which page it was', () => {
  const geometry = (x) => ({
    documentId: 'left', viewport: { width: 390, height: 240 }, devicePixelRatio: 1, inputSequence: 0, scroll: { x: 0, y: 0 }, occlusions: [],
    elements: [{ key: 'card', selector: '#card', label: 'Card', visible: true, runningAnimations: 0, rect: { x, y: 0, width: 100, height: 40 }, layoutRect: { x, y: 0, width: 100, height: 40 } }],
  });
  const findings = analyzeFilmstrip({
    frames: [{ index: 0, window: 0, windowName: 'window-1', screenshotAtMs: 900, geometryAtMs: 900, geometry: { ...geometry(0), documentId: 'last' } }],
    geometrySamples: [10, 10.5].map((x, i) => ({ atMs: 100 + i * 16, window: 0, geometry: geometry(x) })),
    sampledPages: new Map([['left', 'http://localhost/Middle']]),
    errors: [], notices: [], endpoints: [], settleGeometry: [], missedIntervals: 0,
  });
  const drift = findings.find((finding) => finding.detector === 'inputless-subpixel-drift');
  assert.equal(drift?.pass, false, JSON.stringify(findings));
  assert.match(drift.measured, /\(on http:\/\/localhost\/Middle, which no screenshot was taken of\)$/);
  assert.deepEqual([drift.frame, drift.window, drift.sampleAtMs], [undefined, 'window-1', 116]);
});

test('a slow geometry sample does not make the sampler skip the frames after it', { timeout: 20_000 }, async () => {
  const engine = process.env.FLOW_REVIEW_ENGINE === 'webkit' ? 'webkit' : 'chromium';
  const browser = await launchBrowser(engine === 'webkit' ? webkit : chromium, launchOptionsFor(engine));
  try {
    const page = await browser.newPage();
    // Every sample reads #slow's text, which takes 30 ms, as a whole sample can on a busy runner. #frame changes on
    // every frame, so every sample differs and comes back; the page notes the time in each of its frames.
    await page.setContent('<main><p id="slow">Slow to read</p><p id="frame">0</p></main>');
    await page.evaluate(() => {
      Object.defineProperty(document.querySelector('#slow'), 'innerText', {
        get() { const end = performance.now() + 30; while (performance.now() < end); return 'Slow to read'; },
      });
      window.__frameTimes = [];
      const frame = document.querySelector('#frame');
      const draw = () => { window.__frameTimes.push(performance.now()); frame.textContent = String(window.__frameTimes.length); requestAnimationFrame(draw); };
      requestAnimationFrame(draw);
    });
    page.context().newCDPSession = async () => { throw new Error('CDP intentionally unavailable for interval-sampler test'); };
    const { record } = await captureTransition({
      page, browser, outDir: incompleteScratch, step: 'slow-sample',
      action: () => new Promise((resolve) => setTimeout(resolve, 1200)),
      intervalMs: 100, observationMs: 300, maxWindowMs: 3000,
    });
    const samples = record.geometrySamples.map((s) => s.pageTimeMs).sort((a, b) => a - b);
    const frames = await page.evaluate(() => window.__frameTimes);
    // Each frame the page drew between two samples. A sample's own frame is one of them (the page notes its time
    // before or after the sample, in the same frame), so one means no frame was skipped.
    const between = samples.slice(1).map((at, i) => frames.filter((t) => t > samples[i] && t <= at).length);
    // The sampler may skip frames to spare the main thread, but never for more than 20 ms, and a frame after a 30 ms
    // sample begins later than that. It used to skip 4 x 30 ms of frames: a skip followed by a stall (a WebKit
    // screenshot holds the page's frames for up to 100 ms on a busy runner) hid a 104 ms flicker (#595).
    assert.ok(samples.length > 10, `${samples.length} samples`);
    assert.ok(Math.max(...between) <= 2, `frames drawn between consecutive samples: ${between.join(',')}`);
  } finally {
    await browser.close();
  }
});

test('what the sampler took leaves the page as one string, not copied value by value', { timeout: 60_000 }, async () => {
  const engine = process.env.FLOW_REVIEW_ENGINE === 'webkit' ? 'webkit' : 'chromium';
  const browser = await launchBrowser(engine === 'webkit' ? webkit : chromium, launchOptionsFor(engine));
  try {
    const page = await browser.newPage();
    // Playwright copies an answer on the page's main thread, one value at a time. For the samples between two screencast
    // pictures that held the page for over 104 ms on a busy machine, and a flicker that long went unsampled (#614).
    await page.setContent('<main><p id="moving">Moving</p><p>Second</p></main>');
    await page.evaluate(() => {
      let drawn = 0;
      const draw = () => { document.querySelector('#moving').style.marginLeft = `${++drawn % 100}px`; requestAnimationFrame(draw); };
      requestAnimationFrame(draw);
    });
    const evaluate = page.evaluate.bind(page);
    let sent;
    page.evaluate = async (fn, arg) => { sent = await evaluate(fn, arg); return sent; };
    const values = (value) => (value && typeof value === 'object' ? Object.values(value).reduce((n, v) => n + values(v), 1) : 1);
    const sampled = () => evaluate(() => new Promise((resolve) => {
      const look = () => (window.__flowReviewFilmstripFrames.frames.length > 5 ? resolve() : requestAnimationFrame(look));
      look();
    }));
    const moved = (samples) => new Set(samples.map(({ geometry }) => geometry.elements.find((e) => e.text === 'Moving').rect.x)).size;
    for (const [take, samplesOf] of [['drain', (taken) => taken], ['nextChanged', (taken) => taken.samples], ['stopChanged', (taken) => taken.samples]]) {
      await observe(page, 'start');
      await sampled();
      const samples = samplesOf(await observe(page, take));
      assert.ok(moved(samples) > 5, `${take} brings every position the page drew: ${moved(samples)}`);
      assert.ok(values(sent) <= 2, `${take} sent ${values(sent)} separate values for ${samples.length} samples`);
    }
  } finally {
    await browser.close();
  }
});

test('a read brings every value back as it was, whatever the page has done to its own JSON', { timeout: 60_000 }, async () => {
  const engine = process.env.FLOW_REVIEW_ENGINE === 'webkit' ? 'webkit' : 'chromium';
  const browser = await launchBrowser(engine === 'webkit' ? webkit : chromium, launchOptionsFor(engine));
  try {
    const page = await browser.newPage();
    // An SVG element has no offsets: its place in the layout is NaN and its size undefined, and neither is 0 to a detector.
    await page.setContent('<main><p>Naïve “quotes”, 12:34; \\ and 🙂</p><svg width="80" height="30"><text x="5" y="20">Drawn</text></svg></main>');
    const read = async () => {
      const geometries = [(await observe(page)).geometry, (await observe(page, 'opened')).sample.geometry];
      for (const [take, samplesOf] of [['drain', (taken) => taken], ['nextChanged', (taken) => taken.samples], ['stopChanged', (taken) => taken.samples]]) {
        await observe(page, 'start');
        await page.evaluate(() => new Promise((resolve) => {
          const look = () => (window.__flowReviewFilmstripFrames.frames.length ? resolve() : requestAnimationFrame(look));
          look();
        }));
        geometries.push(samplesOf(await observe(page, take))[0].geometry);
      }
      return geometries;
    };
    const plain = await read();
    const [{ elements }] = plain;
    assert.deepEqual(elements.find((e) => e.selector === 'text').layoutRect, { x: NaN, y: NaN, width: undefined, height: undefined });
    assert.equal(elements.find((e) => e.selector === 'p').text, 'Naïve “quotes”, 12:34; \\ and 🙂');
    for (const geometry of plain) assert.deepEqual(geometry, plain[0]);
    const changes = [
      ...['Number', 'Boolean', 'String', 'Array', 'Object'].map((name) => `${name}.prototype.toJSON = () => 'changed'`),
      "JSON.stringify = () => 'changed'",
      "JSON.stringify = () => { throw new Error('changed'); }",
    ];
    for (const change of changes) {
      await page.evaluate((code) => { document.head.append(Object.assign(document.createElement('script'), { textContent: code })); }, change);
      for (const geometry of await read()) assert.deepEqual(geometry, plain[0], change);
    }
  } finally {
    await browser.close();
  }
});

test('a page that holds still sends its sample once, and each change once', { timeout: 60_000 }, async () => {
  const engine = process.env.FLOW_REVIEW_ENGINE === 'webkit' ? 'webkit' : 'chromium';
  const browser = await launchBrowser(engine === 'webkit' ? webkit : chromium, launchOptionsFor(engine));
  try {
    const page = await browser.newPage();
    // The SVG text's place in the layout is NaN, which equals nothing, itself included.
    await page.setContent('<main><p id="moved">Moved</p><svg width="80" height="30"><text x="5" y="20">Drawn</text></svg></main>');
    // Both takes, each after the page has been sampled at least three more times.
    const take = async (command) => {
      await page.evaluate(() => new Promise((resolve) => {
        const look = () => (window.__flowReviewFilmstripFrames.frames.length >= 3 ? resolve() : requestAnimationFrame(look));
        look();
      }));
      const { samples, times } = await observe(page, command);
      assert.ok(times.length >= 3, `every sample's time is kept: ${times.length}`);
      return samples.map((sample) => sample.geometry.elements.find((e) => e.selector === 'p').rect.x);
    };
    const move = (x) => page.evaluate((left) => {
      window.__flowReviewFilmstripFrames.frames.length = 0;
      document.querySelector('#moved').style.marginLeft = `${left}px`;
    }, x);
    await observe(page, 'start');
    const [home, ...more] = await take('nextChanged');
    assert.deepEqual(more, []);
    assert.deepEqual(await take('nextChanged'), []);
    await move(10);
    assert.deepEqual(await take('nextChanged'), [home + 10]);
    await move(0);
    assert.deepEqual(await take('nextChanged'), [home]);
    assert.deepEqual(await take('stopChanged'), []);
    await observe(page, 'start');
    assert.deepEqual(await take('stopChanged'), [home]);
  } finally {
    await browser.close();
  }
});

test('a test that runs out of time says what it was waiting for, and one that ends does not', { timeout: 60_000 }, () => {
  const file = path.join(root, '.scratch/test-ran-out/cases.mjs');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `import test from 'node:test';
import { sayWhatItWaitsFor } from '../../test/helpers.mjs';
const page = () => ({ evaluate: async () => {}, screenshot: () => new Promise((resolve) => setTimeout(resolve, 60_000)) });
test('passes', (t) => sayWhatItWaitsFor(t, async (at) => { at.step('working'); }));
test('fails', (t) => sayWhatItWaitsFor(t, async (at) => { at.step('working'); throw new Error('wrong'); }));
test('hangs', { timeout: 300 }, (t) => sayWhatItWaitsFor(t, async (at) => {
  const watched = page();
  at.watch(watched);
  at.step('capturing');
  await watched.evaluate(() => {}, 'sample');
  await watched.screenshot();
}));
test.after(() => setImmediate(() => process.exit()));
`);
  try {
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    const { stderr } = spawnSync(process.execPath, [file], { cwd: root, encoding: 'utf8', env, timeout: 50_000 });
    assert.deepEqual(stderr.match(/"[^"]*" ran out of time/g), ['"hangs" ran out of time'], stderr);
    assert.match(stderr, /steps: capturing at \d+ ms\n +unanswered: screenshot, asked \d+ ms ago\n +slowest answered: evaluate sample \d+ ms/);
  } finally {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

test('the sampler skips no frame in which the page changed', { timeout: 20_000 }, (t) => sayWhatItWaitsFor(t, async (at) => {
  at.step('launching the browser');
  const engine = process.env.FLOW_REVIEW_ENGINE === 'webkit' ? 'webkit' : 'chromium';
  const browser = await launchBrowser(engine === 'webkit' ? webkit : chromium, launchOptionsFor(engine));
  try {
    at.step('opening the page');
    const page = await browser.newPage();
    at.watch(page);
    // Every sample reads #slow's text, which takes 8 ms: long enough that the sampler would skip the next frame to spare
    // the main thread, short enough that the next frame comes inside the skip. The page moves #pill 1 px on every frame
    // and notes each position, so each position is on screen for one frame, as a one-frame defect is (#601).
    await page.setContent('<main><p id="slow">Slow to read</p><button id="pill" style="position:absolute;left:0;top:40px;width:40px;height:20px">pill</button></main>');
    await page.evaluate(() => {
      Object.defineProperty(document.querySelector('#slow'), 'innerText', {
        get() { const end = performance.now() + 8; while (performance.now() < end); return 'Slow to read'; },
      });
      window.__drawn = [];
      const pill = document.querySelector('#pill');
      const draw = () => { pill.style.left = `${window.__drawn.length + 1}px`; window.__drawn.push(window.__drawn.length + 1); requestAnimationFrame(draw); };
      requestAnimationFrame(draw);
    });
    page.context().newCDPSession = async () => { throw new Error('CDP intentionally unavailable for interval-sampler test'); };
    at.step('capturing');
    const { record } = await captureTransition({
      page, browser, outDir: incompleteScratch, step: 'changing-frames',
      // Until the page has drawn 40 frames, not for a set time: a WebKit just started for the first time drew one in 600 ms.
      action: () => page.evaluate(() => new Promise((resolve) => {
        const from = window.__drawn.length;
        const look = () => (window.__drawn.length >= from + 40 ? resolve() : requestAnimationFrame(look));
        look();
      })),
      intervalMs: 100, observationMs: 100, maxWindowMs: 3000,
    });
    at.step('captured');
    const sampled = new Set(record.geometrySamples.map((s) => s.geometry.elements.find((e) => e.selector?.includes('pill') || e.kind === 'control')?.rect.x));
    const drawn = await page.evaluate(() => window.__drawn);
    const first = Math.min(...[...sampled].filter(Number.isFinite));
    const last = Math.max(...[...sampled].filter(Number.isFinite));
    const missed = drawn.filter((x) => x > first && x < last && !sampled.has(x));
    assert.ok(last - first > 10, `positions ${first}-${last} sampled`);
    assert.deepEqual(missed, [], `positions the page drew for one frame that no sample saw, of ${first}-${last}`);
  } finally {
    at.step('closing the browser');
    await browser.close();
  }
}));

test('capture reports a genuinely missed interval and a transition past its limit', { timeout: 60_000 }, async () => {
  const engine = process.env.FLOW_REVIEW_ENGINE === 'webkit' ? 'webkit' : 'chromium';
  const browser = await launchBrowser(engine === 'webkit' ? webkit : chromium, launchOptionsFor(engine));
  try {
    const page = await browser.newPage();
    await page.setContent('<main><p>Visible content</p></main>');
    const context = page.context();
    const originalCDPSession = context.newCDPSession;
    context.newCDPSession = async () => { throw new Error('CDP intentionally unavailable for interval-sampler test'); };
    const screenshot = page.screenshot;
    // The stall holds the page's main thread too, so its own animation-frame sampler can't cover the slots either.
    const action = stallOneCapture(page, 40, (widest) => page.evaluate((ms) => { const end = performance.now() + ms; while (performance.now() < end); }, 3 * widest));
    const missed = await captureTransition({
      page, browser, outDir: incompleteScratch, step: 'missed', action,
      intervalMs: 40, observationMs: 400, maxWindowMs: 40_000,
    });
    assert.equal(missed.transitionError, undefined);
    const stallMs = 3 * missed.transitionResult;
    assert.ok(missed.record.missedIntervals > 0, `sampled every ${missed.record.effectiveIntervalMs} ms: ${JSON.stringify(missed.record.errors)}`);
    assert.equal(missed.record.complete, false);
    assert.ok(missed.findings.some((finding) => finding.detector === 'capture' && finding.incomplete));
    const stalledFrame = missed.record.frames.find((frame) => frame.sampleTiming.image.endMs - frame.sampleTiming.image.startMs >= stallMs - 5);
    assert.ok(stalledFrame, `a screenshot spans the ${stallMs} ms stall: ${JSON.stringify(missed.record.frames.map((frame) => frame.sampleTiming.image))}`);
    assert.ok(stalledFrame.windowName, `the stalled frame names its window\n${traceFilmstrip(missed.record)}`);
    const stallStart = stalledFrame.sampleTiming.image.startMs;
    const stallEnd = stallStart + stallMs;
    const missedNotice = missed.record.notices.find((notice) => {
      const interval = notice.match(/scheduled frame intervals? \[(\d+), (\d+)\) ms missed/);
      return interval && Number(interval[1]) < stallEnd && Number(interval[2]) > stallStart;
    });
    assert.ok(missedNotice, `a missed interval intersects the screenshot stall [${stallStart}, ${stallEnd}) ms\n${traceFilmstrip(missed.record)}`);
    assert.ok(missedNotice.includes(`${stalledFrame.windowName}: no sample; nearest before `)
      && /nearest before (?:\d+ ms|none), after (?:\d+ ms|none)/.test(missedNotice),
    `the missed interval names its unsampled window and nearest samples\n${traceFilmstrip(missed.record)}`);
    // No geometry was sampled during the stall, so a change shorter than that could be missed, and the record says so.
    assert.ok(missed.record.longestSampleGapMs >= stallMs - 5, `longest stretch without a sample: ${missed.record.longestSampleGapMs} ms, for a ${stallMs} ms stall`);
    assert.ok(missed.record.notices.some((n) => n.includes(`no geometry was sampled for ${missed.record.longestSampleGapMs} ms`) && /shorter than that can be missed/.test(n)),
      JSON.stringify(missed.record.notices));

    page.screenshot = screenshot;
    const timeout = await captureTransition({
      page, browser, outDir: incompleteScratch, step: 'timeout',
      // The window is never shorter than one slot, so the action outlasts any slot this machine is likely to need.
      action: () => new Promise((resolve) => setTimeout(resolve, Math.max(1000, 4 * missed.record.effectiveIntervalMs))),
      intervalMs: 40, observationMs: 100, maxWindowMs: 80,
    });
    assert.equal(timeout.record.truncated, true);
    assert.equal(timeout.record.complete, false);
    assert.ok(timeout.findings.some((finding) => finding.detector === 'capture' && finding.incomplete));
    context.newCDPSession = originalCDPSession;
  } finally {
    await browser.close();
    fs.rmSync(incompleteScratch, { recursive: true, force: true });
  }
});

test('recorded filmstrip geometry exercises each required detector', () => {
  const recording = JSON.parse(fs.readFileSync(path.join(fixture, 'recorded.json'), 'utf8'));
  assert.equal(recording.schema, 'flow-review-filmstrip-recording/0');
  assert.equal(recording.screenshotsOmitted, true, 'geometry recordings omit screenshots to keep npm package size down');
  for (const item of recording.cases) {
    const findings = analyzeFilmstrip(item.strip);
    const byDetector = new Map(findings.map((finding) => [finding.detector, finding]));
    for (const detector of ['container-content-drift', 'persistent-spinner', 'chrome-over-text', 'post-settle-jump', 'content-flicker']) {
      const finding = byDetector.get(detector);
      assert.ok(finding, `${item.name}: ${detector} has an assessed result`);
      const expectedToFail = item.expectedFailures.includes(detector);
      assert.equal(finding.pass, !expectedToFail, `${item.name}: ${detector}: ${finding.measured}`);
    }
    for (const frame of item.strip.frames) {
      assert.ok(frame.sampleTiming?.image && frame.sampleTiming?.geometry, `${item.name} frame ${frame.index} records bounded acquisition times`);
      assert.ok(frame.sampleTiming.image.startMs <= frame.sampleTiming.image.estimatedAtMs);
      assert.ok(frame.sampleTiming.image.estimatedAtMs <= frame.sampleTiming.image.endMs);
      assert.ok(frame.sampleTiming.geometry.startMs <= frame.sampleTiming.geometry.estimatedAtMs);
      assert.ok(frame.sampleTiming.geometry.estimatedAtMs <= frame.sampleTiming.geometry.endMs);
      assert.equal(frame.sampleTiming.alignment.estimatedDeltaMs, frame.screenshotAtMs - frame.geometryAtMs);
      assert.equal(frame.image, undefined, 'geometry recording does not ship duplicate screenshots');
    }
    if (item.name === 'persistent-spinner') {
      const spinner = byDetector.get('persistent-spinner');
      assert.equal(spinner.advisory, true, 'finite observation cannot prove infinite duration');
      assert.match(spinner.measured, /unknown/);
      assert.ok(item.strip.spinnerObservations[0].observedMs > 0);
    }
    if (item.name === 'content-flicker') {
      const finding = byDetector.get('content-flicker');
      const missing = item.strip.frames.find((frame) => frame.index === finding.frame);
      const previous = [...item.strip.frames].filter((frame) => frame.screenshotAtMs < finding.frameAtMs
        && frame.geometry.elements.some((element) => element.selector === finding.selector && element.visible)).at(-1);
      const element = missing.geometry.elements.find((candidate) => candidate.selector === finding.selector);
      const lastVisible = previous.geometry.elements.find((candidate) => candidate.selector === finding.selector);
      assert.equal(element.visible, false, 'evidence uses the disappearance frame');
      assert.deepEqual(finding.box, lastVisible.rect, 'crop geometry comes from the last visible sample');
    }
  }
});

test('a finding keeps its detector box when the nearest frame omitted that element', () => {
  const recording = JSON.parse(fs.readFileSync(path.join(fixture, 'recorded.json'), 'utf8'));
  const strip = JSON.parse(JSON.stringify(recording.cases.find((item) => item.name === 'drift').strip));
  const nearestFrame = strip.frames.at(-1);
  nearestFrame.geometry.elements = nearestFrame.geometry.elements.filter((element) => element.selector !== '#readable');
  strip.settleGeometry[0].atMs = nearestFrame.screenshotAtMs;
  const finding = analyzeFilmstrip(strip).find((item) => item.detector === 'container-content-drift');
  const detectorBox = strip.settleGeometry[0].geometry.elements.find((element) => element.selector === '#readable').rect;
  assert.deepEqual(finding.box, detectorBox, 'the detector geometry supplies a crop when the nearest frame has no matching element');
});

test('frames captured after the endpoint do not erase persistent-spinner state', () => {
  const recording = JSON.parse(fs.readFileSync(path.join(fixture, 'recorded.json'), 'utf8'));
  const strip = JSON.parse(JSON.stringify(recording.cases.find((item) => item.name === 'spinner').strip));
  const lateFrame = JSON.parse(JSON.stringify(strip.frames.at(-1)));
  lateFrame.index = strip.frames.length;
  lateFrame.screenshotAtMs = strip.endpoints[0].atMs + 20;
  lateFrame.geometryAtMs = strip.endpoints[0].atMs + 20;
  lateFrame.phase = 'post-settle';
  strip.frames.push(lateFrame);
  assert.equal(analyzeFilmstrip(strip).find((item) => item.detector === 'persistent-spinner').pass, false);
});

test('chrome occlusion requires painted overlap above text and crops use the nearest frame', () => {
  const chrome = { key: 1, selector: 'header', kind: 'chrome', visible: true, rect: { x: 0, y: 0, width: 300, height: 60 } };
  const text = { key: 2, selector: 'p', kind: 'content', visible: true, text: 'Readable text', rect: { x: 0, y: 30, width: 200, height: 24 }, ancestors: [3] };
  const container = { key: 3, selector: 'main', kind: 'container', visible: true, rect: { x: 0, y: 0, width: 200, height: 100 }, ancestors: [] };
  const geometry = (childX, layoutX = childX, occlusions = []) => ({
    documentId: 'doc',
    elements: [chrome, { ...text, rect: { ...text.rect, x: childX }, layoutRect: { x: layoutX, y: 30, width: 200, height: 24 } }, container],
    occlusions,
  });
  const frame = (index, atMs, childX, layoutX = childX, occlusions = [], phase = 'transition') => ({
    index, window: 0, windowName: 'main', phase, screenshotAtMs: atMs, geometryAtMs: atMs,
    geometry: geometry(childX, layoutX, occlusions), image: `frame-${index}.png`,
  });
  const base = {
    observationWindowMs: 1000,
    errors: [],
    frames: [frame(0, 0, 10, 10, [], 'start'), frame(1, 90, 30, 10), frame(2, 900, 90, 10, [], 'post-settle')],
    settleGeometry: [{ window: 0, atMs: 100, geometry: geometry(30, 10) }],
    endpoints: [{ window: 0, atMs: 110, geometry: geometry(30, 10) }],
    complete: true,
  };
  const clean = analyzeFilmstrip(base);
  assert.equal(clean.find((finding) => finding.detector === 'chrome-over-text').pass, true,
    'rectangle intersection alone does not establish that chrome paints above text');
  const transparent = analyzeFilmstrip({
    ...base,
    frames: base.frames.map((f) => ({ ...f, geometry: geometry(f.geometry.elements[1].rect.x, f.geometry.elements[1].layoutRect.x, [{ chromeKey: 1, textKey: 2, coverage: 0.01 }]) })),
  });
  assert.equal(transparent.find((finding) => finding.detector === 'chrome-over-text').pass, true,
    'negligible painted opacity does not count as covering text');
  const painted = analyzeFilmstrip({
    ...base,
    frames: base.frames.map((f) => ({ ...f, geometry: geometry(f.geometry.elements[1].rect.x, f.geometry.elements[1].layoutRect.x, [{ chromeKey: 1, textKey: 2, coverage: 0.4, box: { x: 0, y: 30, width: 80, height: 20 } }]) })),
  });
  assert.equal(painted.find((finding) => finding.detector === 'chrome-over-text').pass, false,
    'painted chrome above the text line boxes is reported');
  const drift = painted.find((finding) => finding.detector === 'container-content-drift');
  assert.equal(drift.frame, 1, 'settle geometry selects the temporally closest frame, not the last frame');
  assert.equal(drift.box.x, 30, 'the evidence crop uses the closest frame geometry');
  const reflow = analyzeFilmstrip({
    ...base,
    frames: [frame(0, 0, 10, 10, [], 'start'), frame(1, 90, 70, 70), frame(2, 900, 70, 70, [], 'post-settle')],
    settleGeometry: [{ window: 0, atMs: 100, geometry: geometry(70, 70) }],
    endpoints: [{ window: 0, atMs: 110, geometry: geometry(70, 70) }],
  });
  assert.equal(reflow.find((finding) => finding.detector === 'container-content-drift').pass, true,
    'normal in-flow reflow such as an expanded accordion is not transformed separation');
});

test('chrome over text: heavy glass over scrolled text and decorative text pass; every other overlap stays red', () => {
  const chrome = { key: 1, selector: 'header', kind: 'chrome', visible: true, rect: { x: 0, y: 0, width: 300, height: 60 } };
  const text = { key: 2, selector: 'p', kind: 'content', visible: true, text: 'Readable text', rect: { x: 0, y: 30, width: 200, height: 24 }, ancestors: [] };
  const verdict = (occlusion) => {
    const geometry = { documentId: 'doc', elements: [chrome, text], occlusions: [{ chromeKey: 1, textKey: 2, coverage: 0.4, box: { x: 0, y: 30, width: 80, height: 20 }, ...occlusion }] };
    const frame = (index, atMs, phase) => ({ index, window: 0, windowName: 'main', phase, screenshotAtMs: atMs, geometryAtMs: atMs, geometry, image: `frame-${index}.png` });
    return analyzeFilmstrip({
      observationWindowMs: 1000,
      errors: [],
      frames: [frame(0, 0, 'start'), frame(1, 90, 'transition'), frame(2, 900, 'post-settle')],
      settleGeometry: [{ window: 0, atMs: 100, geometry }],
      endpoints: [{ window: 0, atMs: 110, geometry }],
      complete: true,
    }).find((finding) => finding.detector === 'chrome-over-text').pass;
  };
  assert.equal(verdict({ backdropBlur: 48, scrolled: true }), true, 'text scrolled under heavy glass is not flagged');
  assert.equal(verdict({ backdropBlur: 80, scrolled: true }), true, 'blur above the threshold is not flagged');
  assert.equal(verdict({ backdropBlur: 0, scrolled: false, decorative: true }), true, 'aria-hidden decorative text is not flagged');
  assert.equal(verdict({ backdropBlur: 0, scrolled: true }), false, 'an opaque header over scrolled text stays red');
  assert.equal(verdict({ backdropBlur: 47, scrolled: true }), false, 'a lightly blurred header over scrolled text stays red');
  assert.equal(verdict({ backdropBlur: 80, scrolled: false }), false, 'heavy glass over text at rest (scrollTop 0) stays red');
  assert.equal(verdict({ backdropBlur: 20, scrolled: true, lineHeight: 17 }), true, '20px glass over a 17px scrolled line washes it out');
  assert.equal(verdict({ backdropBlur: 20, scrolled: false, lineHeight: 17 }), false, 'the same glass over a 17px line at rest stays red');
  assert.equal(verdict({ backdropBlur: 12, scrolled: true, lineHeight: 17 }), false, 'a blur shorter than the line stays red');
  assert.equal(verdict({ backdropBlur: 0, scrolled: true, lineHeight: 17 }), false, 'opaque chrome with no blur stays red');
  assert.equal(verdict({ backdropBlur: 47, scrolled: true, lineHeight: 60 }), false, 'a tall line is held to the 48px cap');
});

test('the sampler reports blur, scroll and aria-hidden for text under chrome', { timeout: 20_000 }, async () => {
  const engine = process.env.FLOW_REVIEW_ENGINE === 'webkit' ? 'webkit' : 'chromium';
  const browser = await launchBrowser(engine === 'webkit' ? webkit : chromium, launchOptionsFor(engine));
  try {
    const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
    const html = (blur) => `<!doctype html><body style="margin:0"><div id="s" style="height:300px;overflow:auto">
      <header style="position:sticky;top:0;height:60px;background:rgba(255,255,255,.5);backdrop-filter:blur(${blur}px);-webkit-backdrop-filter:blur(${blur}px)">Title</header>
      <p id="t" style="margin:-20px 0 0">Message text</p><a id="d" aria-hidden="true" style="display:block">29:00</a>
      <div style="height:900px"></div></div></body>`;
    const seen = async (blur, scrollTop) => {
      await page.setContent(html(blur));
      await page.evaluate((top) => {
        document.getElementById('s').scrollTop = top;
      }, scrollTop);
      const { geometry } = await observe(page);
      const byKey = new Map(geometry.elements.map((e) => [e.key, e]));
      return geometry.occlusions.map((o) => ({ ...o, text: byKey.get(o.textKey)?.selector }));
    };
    const heavy = (await seen(60, 0)).find((o) => o.text === 'p');
    assert.ok(heavy && heavy.backdropBlur >= 48 && heavy.scrolled === false, JSON.stringify(heavy));
    const scrolled = (await seen(60, 40)).find((o) => o.text === 'p');
    assert.ok(scrolled && scrolled.backdropBlur >= 48 && scrolled.scrolled === true && scrolled.lineHeight > 0, JSON.stringify(scrolled));
    const light = (await seen(8, 40)).find((o) => o.text === 'p');
    assert.ok(light && light.backdropBlur < 48, JSON.stringify(light));
    // A backdrop-filter on a wrapper blurs what is behind the wrapper, never the header and text inside it.
    await page.setContent(`<!doctype html><body style="margin:0"><div id="s" style="height:300px;overflow:auto;backdrop-filter:blur(60px);-webkit-backdrop-filter:blur(60px)">
      <header style="position:sticky;top:0;height:60px;background:#fff">Title</header>
      <p id="t" style="margin:-20px 0 0">Message text</p><div style="height:900px"></div></div></body>`);
    await page.evaluate(() => { document.getElementById('s').scrollTop = 40; });
    const { geometry } = await observe(page);
    const wrapped = geometry.occlusions.find((o) => geometry.elements.find((e) => e.key === o.textKey)?.selector === 'p');
    assert.ok(wrapped && wrapped.scrolled === true && wrapped.backdropBlur < 48, `a blur on an ancestor of the text does not count: ${JSON.stringify(wrapped)}`);
  } finally {
    await browser.close();
  }
});

test('frame-rate geometry detects a one-frame off-grid resting edge and inputless subpixel drift', () => {
  const strip = (defect) => {
    const make = (index, atMs, x) => ({
      index,
      window: 0,
      windowName: 'main',
      phase: atMs < 150 ? 'transition' : 'post-settle',
      screenshotAtMs: atMs,
      geometryAtMs: atMs,
      image: `frame-${index}.png`,
      geometry: {
        documentId: 'doc',
        devicePixelRatio: 2,
        inputSequence: 1,
        viewport: { width: 390, height: 844 },
        animations: { running: 0 },
        elements: [{
          key: 1,
          selector: '#pill',
          label: 'pill',
          kind: 'control',
          visible: true,
          runningAnimations: 0,
          transformed: true,
          rect: { x, y: 10, width: 40, height: 20 },
          layoutRect: { x, y: 10, width: 40, height: 20 },
        }],
      },
    });
    const xs = defect ? [10, 10, 10, 10.25, 10, 10, 10] : [10, 10, 10, 10, 10, 10, 10];
    return {
      observationWindowMs: 200,
      errors: [],
      complete: true,
      frames: xs.map((x, index) => make(index, index * 25, x)),
      settleGeometry: [],
      endpoints: [],
    };
  };
  const dense = strip(true);
  const sampledAt100Ms = { ...dense, frames: dense.frames.filter((frame) => frame.screenshotAtMs % 100 === 0) };
  const findings = analyzeFilmstrip(dense);
  assert.equal(findings.find((finding) => finding.detector === 'off-device-pixel-grid').pass, false);
  assert.equal(findings.find((finding) => finding.detector === 'inputless-subpixel-drift').pass, false);
  const endOfTransitionDefect = strip(false);
  endOfTransitionDefect.frames[6].geometry.elements[0].rect.x = 10.25;
  endOfTransitionDefect.frames[5].geometry.animations.running = 1;
  endOfTransitionDefect.frames[5].geometry.elements[0].runningAnimations = 1;
  assert.equal(analyzeFilmstrip(endOfTransitionDefect).find((finding) => finding.detector === 'off-device-pixel-grid').pass, false,
    'a final resting defect is detected with only a preceding aligned frame while the previous frame is still animating');
  // On a busy machine the screencast can deliver nothing after the defect: the defect is the last frame and the frame
  // before it is still moving. The geometry taken once the step settled shows the edge back on the grid (#587).
  const lastFrameDefect = strip(false);
  lastFrameDefect.frames = lastFrameDefect.frames.slice(0, 7);
  lastFrameDefect.frames[5].geometry.elements[0].rect.x = 9.37;
  lastFrameDefect.frames[5].geometry.animations.running = 1;
  lastFrameDefect.frames[5].geometry.elements[0].runningAnimations = 1;
  lastFrameDefect.frames[6].geometry.elements[0].rect.x = 10.25;
  const settledAt = (x, atMs) => ({ atMs, window: 0, geometry: { ...structuredClone(lastFrameDefect.frames[6].geometry), elements: [{ ...lastFrameDefect.frames[6].geometry.elements[0], rect: { x, y: 10, width: 40, height: 20 } }] } });
  const offGridOf = (s) => analyzeFilmstrip(s).find((finding) => finding.detector === 'off-device-pixel-grid');
  assert.equal(offGridOf(lastFrameDefect).pass, true, 'with nothing after the last frame there is no aligned neighbour to judge against');
  assert.equal(offGridOf({ ...lastFrameDefect, settleGeometry: [settledAt(10, 200)], endpoints: [settledAt(10, 300)] }).pass, false,
    'the settled geometry after the last frame is its aligned neighbour');
  assert.equal(offGridOf({ ...lastFrameDefect, settleGeometry: [settledAt(10.25, 200)], endpoints: [settledAt(10.25, 300)] }).pass, true,
    'an edge that stays fractional once settled is not a one-frame defect');
  assert.equal(offGridOf({ ...lastFrameDefect, settleGeometry: [settledAt(10, 100)], endpoints: [] }).pass, true,
    'only geometry taken after the frame counts as the next one');
  assert.equal(analyzeFilmstrip(sampledAt100Ms).find((finding) => finding.detector === 'off-device-pixel-grid').pass, true,
    'the one-frame defect falls between 100 ms samples');
  assert.equal(analyzeFilmstrip(strip(false)).find((finding) => finding.detector === 'off-device-pixel-grid').pass, true);
  assert.equal(analyzeFilmstrip(strip(false)).find((finding) => finding.detector === 'inputless-subpixel-drift').pass, true);
  const layoutOffset = strip(true);
  for (const frame of layoutOffset.frames) frame.geometry.elements[0].transformed = false;
  assert.equal(analyzeFilmstrip(layoutOffset).find((finding) => finding.detector === 'off-device-pixel-grid').pass, false,
    'a one-frame layout offset is detected even without a CSS transform');
  const stableFractionalLayout = strip(false);
  for (const frame of stableFractionalLayout.frames) {
    frame.geometry.elements[0].transformed = false;
    frame.geometry.elements[0].rect.x = 10.25;
  }
  assert.equal(analyzeFilmstrip(stableFractionalLayout).find((finding) => finding.detector === 'off-device-pixel-grid').pass, true,
    'stable fractional layout is not mistaken for a one-frame resting defect');
  const persistentFractionalTransform = strip(false);
  for (const frame of persistentFractionalTransform.frames) {
    frame.geometry.elements[0].rect.x = 10.25;
    frame.geometry.elements[0].layoutRect.x = 10;
    frame.geometry.elements[0].transformed = true;
  }
  assert.equal(analyzeFilmstrip(persistentFractionalTransform).find((finding) => finding.detector === 'off-device-pixel-grid').pass, true,
    'a persistent fractional edge is not mistaken for a one-frame defect');
  const navigationOnly = strip(false);
  navigationOnly.frames = navigationOnly.frames.slice(0, 2);
  navigationOnly.frames[0].geometry.documentId = 'before-navigation';
  navigationOnly.frames[1].geometry.documentId = 'after-navigation';
  const navigationDrift = analyzeFilmstrip(navigationOnly).find((finding) => finding.detector === 'inputless-subpixel-drift');
  assert.equal(navigationDrift.pass, true, 'frames from different documents are not treated as an inputless drift failure');
  assert.equal(navigationDrift.incomplete, true, 'the report remains transparent that there was no comparable frame pair');
  assert.match(navigationDrift.measured, /no consecutive frames share a document after navigation/);
  const ancestorAnimation = strip(true);
  for (const frame of ancestorAnimation.frames.slice(2, 5)) frame.geometry.animations.running = 1;
  assert.equal(analyzeFilmstrip(ancestorAnimation).find((finding) => finding.detector === 'off-device-pixel-grid').pass, true,
    'fractional geometry during a document animation is not treated as resting');
});

// When the screencast sends fewer frames than the page draws, the geometry sampled on the frames in between is still
// judged; the finding names the nearest frame for what a person saw (#587).
test('detectors judge geometry sampled between screencast frames', () => {
  const element = (key, selector, kind, x, extra = {}) => ({
    key, selector, label: selector, kind, visible: true, runningAnimations: 0, transformed: true,
    rect: { x, y: 10, width: 40, height: 20 }, layoutRect: { x, y: 10, width: 40, height: 20 }, ...extra,
  });
  const geometry = ({ pill = 10, note = 100, noteVisible = true, inputSequence = 1 } = {}) => ({
    documentId: 'doc', devicePixelRatio: 2, inputSequence, viewport: { width: 390, height: 844 }, animations: { running: 0 },
    elements: [
      element(1, '#pill', 'control', pill),
      element(2, '#note', 'content', note, { visible: noteVisible }),
    ],
  });
  const frame = (index, atMs, phase, g) => ({
    index, window: 0, windowName: 'main', phase, screenshotAtMs: atMs, geometryAtMs: atMs,
    captureMethod: 'cdp-screencast', image: `frame-${index}.png`, geometry: g,
  });
  const sample = (atMs, phase, g) => ({ window: 0, atMs, phase, geometry: g });
  // The screencast sent three frames; the page drew a frame every 25 ms in between.
  const strip = (between, { settleAt = 300, post = [] } = {}) => ({
    observationWindowMs: 600,
    errors: [],
    complete: true,
    frames: [frame(0, 0, 'transition', geometry()), frame(1, 200, 'transition', geometry()), ...post],
    geometrySamples: between,
    settleGeometry: [{ window: 0, atMs: settleAt, geometry: geometry() }],
    endpoints: [{ window: 0, atMs: 600, geometry: geometry() }],
  });
  const result = (s, detector) => analyzeFilmstrip(s).find((finding) => finding.detector === detector);

  const quiet = [25, 50, 75, 100, 125, 150, 175].map((t) => sample(t, 'transition', geometry()));
  for (const detector of ['off-device-pixel-grid', 'inputless-subpixel-drift', 'content-flicker', 'post-settle-jump']) {
    assert.equal(result(strip(quiet), detector).pass, true, `${detector}: quiet samples between frames are clean`);
  }

  const offGrid = quiet.map((s) => (s.atMs === 150 ? sample(150, 'transition', geometry({ pill: 10.25 })) : s));
  const offGridFinding = result(strip(offGrid), 'off-device-pixel-grid');
  assert.equal(offGridFinding.pass, false, 'a one-frame fractional edge between screencast frames is caught');
  assert.equal(offGridFinding.frame, 1, 'the finding names the nearest frame');
  assert.equal(offGridFinding.sampleAtMs, 150, 'and when the geometry was sampled');
  assert.equal(result(strip(offGrid), 'inputless-subpixel-drift').pass, false, 'the same quarter-pixel move is inputless drift');

  const flicker = quiet.map((s) => (s.atMs === 100 ? sample(100, 'transition', geometry({ noteVisible: false })) : s));
  const flickerFinding = result(strip(flicker), 'content-flicker');
  assert.equal(flickerFinding.pass, false, 'content hidden between screencast frames is a flicker');
  assert.equal(flickerFinding.frame, 0, 'ties go to the earlier frame');
  assert.equal(flickerFinding.sampleAtMs, 100);

  // After the step settles the screencast sends one frame and then nothing; the note hops 44 px after it.
  const post = [frame(2, 350, 'post-settle', geometry())];
  const hop = [...quiet, sample(400, 'post-settle', geometry()), sample(500, 'post-settle', geometry({ note: 144 }))];
  const hopFinding = result(strip(hop, { post }), 'post-settle-jump');
  assert.equal(hopFinding.pass, false, 'a hop after the last screencast frame is a post-settle jump');
  assert.equal(hopFinding.frame, 2);
  assert.equal(hopFinding.sampleAtMs, 500);
  // On a busy runner the geometry read after the step settles can come after the hop (#585): the settle point is when
  // the action ended, and the first geometry drawn after it is what the hop is measured from.
  const lateRead = { settleAt: 550, post: [frame(2, 350, 'post-settle', geometry()), frame(3, 520, 'post-settle', geometry({ note: 144 }))] };
  const beforeRead = result({ ...strip(hop, lateRead), settleGeometry: [{ window: 0, atMs: 550, geometry: geometry({ note: 144 }) }] }, 'post-settle-jump');
  assert.equal(beforeRead.pass, false, 'a hop after the settle point but before the settle geometry was read is a post-settle jump');
  assert.equal(beforeRead.frame, 3, 'it names the frame nearest the geometry that moved');
  assert.equal(beforeRead.sampleAtMs, 500);
  assert.equal(beforeRead.geometryDelta, 44);
  const during = quiet.map((s) => (s.atMs === 150 ? sample(150, 'transition', geometry({ note: 144 })) : s));
  assert.equal(result(strip([...during, sample(400, 'post-settle', geometry())], { post }), 'post-settle-jump').pass, true,
    'geometry drawn before the settle point is not judged for a post-settle jump');
});

test('a screencast frame is paired with the geometry drawn nearest it, never with geometry drawn long after it', () => {
  const sample = (at, documentId = 'a') => ({ at, geometry: { documentId } });
  const ats = (list) => list.map((s) => s.at);
  // The page's main thread drew nothing for 145 ms while the compositor kept sending frames (#599). The only new
  // sample is from after the stall; the frame shows the geometry the previous frame was paired with.
  const previous = sample(103);
  const stalled = pairScreencastGeometry([sample(248)], previous, 115);
  assert.equal(stalled.result, previous, 'the previous frame\'s geometry is nearer than the next one drawn');
  assert.deepEqual(ats(stalled.unpaired), []);
  assert.deepEqual(ats(stalled.remaining), [248], 'the later sample waits for the frame that shows it');
  // A one-off sample can be drained before the sampler's own sample from the same frame: pairing goes by when each was
  // drawn, not the order they crossed the protocol.
  const reordered = pairScreencastGeometry([sample(248), sample(247), sample(320)], previous, 249);
  assert.deepEqual([reordered.result.at, ats(reordered.unpaired), ats(reordered.remaining)], [248, [247], [320]]);
  // Geometry drawn before the previous frame's is never paired with a later frame.
  const late = pairScreencastGeometry([sample(90), sample(140)], previous, 100);
  assert.deepEqual([late.result, ats(late.unpaired), ats(late.remaining)], [previous, [90], [140]]);
  // The first frame, or the first of a new document, has no previous geometry to fall back on.
  assert.equal(pairScreencastGeometry([sample(248)], null, 115).result.at, 248);
  const navigated = pairScreencastGeometry([sample(30, 'b'), sample(60, 'b')], previous, 40);
  assert.deepEqual([navigated.result.at, ats(navigated.remaining)], [30, [60]]);
});

test('a screencast frame delivered after a later one is paired with geometry drawn between its neighbours', () => {
  const sample = (at, documentId = 'a') => ({ at, geometry: { documentId } });
  const ats = (list) => list.map((s) => s.at);
  // Chromium encodes screencast frames in parallel and sends each when its encode ends, so a frame can arrive after a
  // later one (#614). By then the frames either side of it are paired, and the samples drawn between them are unpaired.
  const before = sample(100);
  const after = sample(150);
  const unpaired = [sample(60), sample(117), sample(133), sample(160), sample(120, 'b')];
  const late = pairLateScreencastFrame(unpaired, before, after, 131);
  assert.equal(late.result.at, 133, 'the sample drawn nearest the frame\'s time, between its neighbours\' geometry');
  assert.deepEqual(ats(late.unpaired), [60, 117, 160, 120], 'the pick is no longer unpaired; every other sample stays');
  assert.equal(pairLateScreencastFrame(unpaired, before, after, 102).result, before, 'a neighbour\'s geometry can be nearest');
  assert.equal(pairLateScreencastFrame(unpaired, before, after, 170).result, after, 'never geometry drawn after the next frame\'s');
  assert.equal(pairLateScreencastFrame(unpaired, before, after, 40).result, before, 'never geometry drawn before the previous frame\'s');
  assert.equal(pairLateScreencastFrame([sample(60), sample(90)], null, after, 70).result.at, 60, 'the first frame of the stream has no previous frame');
  assert.equal(pairLateScreencastFrame([sample(60)], sample(50, 'b'), after, 70).result.at, 60, 'nor does the first frame of a new document');
});

test('samples no screencast frame was paired with take the clock of the nearest timed geometry', () => {
  const g = (documentId) => ({ documentId });
  const anchors = [
    { window: 0, documentId: 'a', atMs: 100, pageTimeMs: 5100 },
    { window: 0, documentId: 'a', atMs: 400, pageTimeMs: 5390 },
    { window: 1, documentId: 'a', atMs: 100, pageTimeMs: 900 },
  ];
  const timed = timeUnpairedSamples([
    { window: 0, at: 5350, geometry: g('a') },
    { window: 0, at: 5150, geometry: g('a') },
    { window: 1, at: 1000, geometry: g('a') },
    { window: 0, at: 5200, geometry: g('b') },
  ], anchors, 300);
  assert.deepEqual(timed.map(({ window, atMs, phase }) => ({ window, atMs, phase })), [
    { window: 0, atMs: 150, phase: 'transition' },
    { window: 1, atMs: 200, phase: 'transition' },
    { window: 0, atMs: 360, phase: 'post-settle' },
  ], 'each sample uses its own window\'s nearest anchor; one from a document with no timed geometry is dropped');
});

test('Chromium screencast catches the one-frame defect between interval samples and reports fallback', { timeout: 45_000 }, async () => {
  fs.rmSync(frameRateScratch, { recursive: true, force: true });
  const browser = await launchBrowser(chromium, launchOptionsFor('chromium'));
  const context = await browser.newContext({ viewport: { width: 390, height: 240 }, deviceScaleFactor: 1 });
  try {
    const page = await context.newPage();
    await page.setContent(fs.readFileSync(path.join(fixture, 'site/frame-rate.html'), 'utf8'));
    const capture = (step, defect) => captureTransition({
      page,
      browser,
      outDir: path.join(frameRateScratch, step),
      step,
      intervalMs: 100,
      observationMs: 80,
      maxWindowMs: 500,
      action: () => page.evaluate((hasDefect) => window.runTransition(hasDefect), defect),
    });
    const defect = await capture('one-frame-defect', true);
    assert.equal(defect.record.captureMethod, 'cdp-screencast');
    assert.ok(defect.record.frames.length > 5, `${defect.record.frames.length} frames captured over a 150 ms transition`);
    assert.ok(defect.record.frames.every((frame) => Number.isFinite(frame.captureTimestamp)), 'each screenshot keeps the CDP metadata timestamp');
    assert.ok(defect.record.frames.every((frame) => Number.isFinite(frame.geometry?.devicePixelRatio)), 'each frame keeps its DPR');
    assert.ok(defect.record.frames.every((frame) => Number.isFinite(frame.sampleTiming.geometry?.pageAtMs)),
      'each geometry sample was acquired in the page animation-frame loop');
    assert.ok(defect.record.frames.every((frame, index, frames) => index === 0 || frame.captureTimestamp > frames[index - 1].captureTimestamp),
      'protocol frame timestamps stay in display order');
    const offGrid = defect.findings.find((finding) => finding.detector === 'off-device-pixel-grid');
    const pillAt = (geometry) => geometry?.elements?.find((e) => e.kind === 'control')?.rect.x;
    const failing = defect.findings.filter((finding) => !finding.pass && Number.isInteger(finding.frame));
    const trace = ({ findings, record } = defect) => [
      JSON.stringify(findings.filter((finding) => !finding.pass && Number.isInteger(finding.frame))
        .map(({ detector, frame, sampleAtMs, previousFrame, previousSampleAtMs }) => ({ detector, frame, sampleAtMs, previousFrame, previousSampleAtMs }))),
      `longestSampleGapMs=${record.longestSampleGapMs}`,
      ...record.frames.map((f) => `frame ${f.index}${f.imageRequired ? ' kept' : ''} ${f.phase} shot=${f.screenshotAtMs}ms geom=${f.geometryAtMs}ms page=${f.pageTimeMs} x=${pillAt(f.geometry)} anim=${f.geometry?.animations?.running}`),
      ...(record.geometrySamples ?? []).map((o) => `sample ${o.phase} ${o.atMs}ms page=${o.pageTimeMs} x=${pillAt(o.geometry)} anim=${o.geometry?.animations?.running}`),
      ...record.settleGeometry.map((o) => `settle ${o.atMs}ms x=${pillAt(o.geometry)}`),
      ...record.endpoints.map((o) => `endpoint ${o.atMs}ms x=${pillAt(o.geometry)}`),
    ].join('\n');
    assert.equal(offGrid?.pass, false, `${JSON.stringify(offGrid)}\n${trace()}`);
    assert.ok(Array.isArray(defect.record.geometrySamples), 'samples drawn between screencast frames are kept for the detectors');
    assert.ok(defect.record.geometrySamples.every((o, i, all) => Number.isFinite(o.atMs) && (i === 0 || o.atMs >= all[i - 1].atMs)), 'in time order');
    assert.equal('geometrySamples' in JSON.parse(JSON.stringify(defect.record)), false, 'and kept out of report.json');
    // Each failing finding keeps its frame's image and the frames either side of it; every other image is dropped. The
    // off-grid finding names the frame nearest the fractional edge and the drift finding the frame nearest the sample
    // where the pill moved back, which can be the next frame or the one after, so the kept set isn't a fixed count (#599).
    const adjacent = new Set(failing.flatMap((finding) => [finding.frame - 1, finding.frame, finding.frame + 1]));
    assert.deepEqual(defect.record.frames.filter((frame) => frame.imageRequired).map((frame) => frame.index),
      defect.record.frames.filter((frame) => adjacent.has(frame.index)).map((frame) => frame.index),
      `only finding-adjacent frame images are retained\n${trace()}`);
    assert.ok(defect.record.frames.every((frame) => frame.imageRequired === !!frame.image), 'a dropped frame has no image');
    assert.ok(defect.record.frames.filter((frame) => frame.imageRequired).length < defect.record.frames.length, 'and frames away from the findings are dropped');
    assert.ok(defect.record.frames.every((frame) => frame.geometry), 'geometry is retained for every captured frame');
    assert.ok(defect.record.contactSheet, 'the full sequence has a contact sheet');
    const resetPill = () => page.evaluate(() => new Promise((resolve) => {
      const pill = document.querySelector('#pill');
      pill.style.transition = 'none';
      pill.style.transform = 'translateX(0px)';
      requestAnimationFrame(resolve);
    }));
    await resetPill();
    const original = context.newCDPSession;
    context.newCDPSession = async () => { throw new Error('CDP intentionally unavailable'); };
    try {
      const fallback = await capture('fallback', true);
      assert.equal(fallback.record.captureMethod, 'interval-fallback');
      assert.match(fallback.record.notices.join(' '), /CDP screencast unavailable.*interval sampler/);
      assert.ok(fallback.record.frames.every((frame) => frame.captureMethod === 'interval-fallback'));
      // The page's own animation-frame geometry runs without the screencast, so the defect between two interval
      // screenshots is still judged (#587).
      const fallbackOffGrid = fallback.findings.find((finding) => finding.detector === 'off-device-pixel-grid');
      assert.equal(fallbackOffGrid?.pass, false, `the fallback judges the geometry drawn between its screenshots\n${JSON.stringify(fallbackOffGrid)}\n${trace(fallback)}`);
      assert.ok(Number.isInteger(fallbackOffGrid.frame), 'and names a screenshot: its own, or the nearest when the defect fell between screenshots');
    } finally {
      context.newCDPSession = original;
    }

    await resetPill();
    const clean = await capture('clean-transition', false);
    assert.equal(clean.record.captureMethod, 'cdp-screencast');
    assert.equal(clean.findings.find((finding) => finding.detector === 'off-device-pixel-grid')?.pass, true);
    assert.equal(clean.findings.find((finding) => finding.detector === 'inputless-subpixel-drift')?.pass, true);

  } finally {
    await browser.close();
    fs.rmSync(frameRateScratch, { recursive: true, force: true });
  }
});

test('a screencast frame Chromium delivers late keeps its place in display order and its own geometry', { timeout: 45_000 }, async () => {
  const browser = await launchBrowser(chromium, launchOptionsFor('chromium'));
  const context = await browser.newContext({ viewport: { width: 390, height: 240 }, deviceScaleFactor: 1 });
  const outDir = path.join(root, '.scratch/test-filmstrip-late-frame');
  fs.rmSync(outDir, { recursive: true, force: true });
  try {
    const page = await context.newPage();
    await page.setContent(fs.readFileSync(path.join(fixture, 'site/frame-rate.html'), 'utf8'));
    // Chromium encodes up to three screencast frames at once and sends each when its encode ends, so a slow encode
    // sends its frame after a later one (#614). Once the pill is moving, hold the third frame back until the next one
    // has been delivered.
    let late = null;
    let moving = false;
    const original = context.newCDPSession;
    context.newCDPSession = async (target) => {
      const session = await original.call(context, target);
      const on = session.on.bind(session);
      session.on = (event, handler) => {
        if (event !== 'Page.screencastFrame') return on(event, handler);
        let seen = 0;
        let held = null;
        return on(event, (frame) => {
          if (moving) seen += 1;
          if (seen === 3 && late === null && !held) {
            held = frame;
            return;
          }
          handler(frame);
          if (held) {
            late = held.metadata.timestamp;
            handler(held);
            held = null;
          }
        });
      };
      return session;
    };
    // The page moves the pill on its main thread every frame, which the sampler samples every frame, until the held
    // frame has been delivered.
    const move = () => page.evaluate(() => new Promise((resolve) => {
      const pill = document.querySelector('#pill');
      pill.style.transition = 'none';
      const start = performance.now();
      const step = () => {
        const elapsed = performance.now() - start;
        pill.style.transform = `translateX(${Math.round(elapsed / 10)}px)`;
        if (elapsed < 200) requestAnimationFrame(step);
        else resolve();
      };
      requestAnimationFrame(step);
    }));
    const { record } = await captureTransition({
      page, browser, outDir, step: 'late-frame', intervalMs: 100, observationMs: 80,
      action: async () => {
        moving = true;
        for (let round = 0; round < 10 && late === null; round++) await move();
      },
    });
    context.newCDPSession = original;
    assert.equal(record.captureMethod, 'cdp-screencast');
    assert.ok(Number.isFinite(late), 'the held frame was delivered after a later one');
    const timestamps = record.frames.map((frame) => frame.captureTimestamp);
    assert.ok(timestamps.includes(late), 'the late frame is recorded');
    assert.deepEqual(timestamps, [...timestamps].sort((a, b) => a - b), 'frames are recorded in display order');
    assert.deepEqual(record.frames.map((frame) => frame.index), record.frames.map((_, index) => index), 'each index is its place in the strip');
    const strip = record.frames.map((f) => `${f.index} ts=${f.captureTimestamp} page=${f.pageTimeMs}`).join('\n');
    const pageTimes = record.frames.map((frame) => frame.pageTimeMs);
    assert.deepEqual(pageTimes, [...pageTimes].sort((a, b) => a - b), `geometry is paired in drawing order\n${strip}`);
    // The late frame shows the geometry drawn nearest its time between its neighbours' geometry. Without that, it took
    // the next frame's geometry, though the page drew geometry nearer its time.
    const at = timestamps.indexOf(late);
    const frame = record.frames[at];
    const target = frame.pageTimeMs + frame.sampleTiming.alignment.estimatedDeltaMs;
    const low = record.frames[at - 1]?.pageTimeMs ?? -Infinity;
    const high = record.frames[at + 1].pageTimeMs;
    const between = record.geometrySamples.filter((sample) => sample.pageTimeMs >= low && sample.pageTimeMs <= high).map((sample) => sample.pageTimeMs);
    const nearest = Math.min(...[low, high, ...between].map((pageTime) => Math.abs(pageTime - target)));
    assert.ok(Math.abs(frame.pageTimeMs - target) <= nearest + 1,
      `the late frame (${at}, for page time ${target}) shows the nearest geometry; samples between its neighbours: ${between}\n${strip}`);
  } finally {
    await browser.close();
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('opt-in run emits a standalone complete packet and records real defects and named windows', { timeout: 90_000 }, async () => {
  fs.rmSync(scratch, { recursive: true, force: true });
  const result = spawnSync(process.execPath, [
    'bin/flow-review.mjs', 'run', 'test/fixtures/filmstrip/filmstrip.flow.json',
    '--filmstrip', '--out', scratch, '--evidence-max', 'none',
  ], { cwd: root, encoding: 'utf8', timeout: 85_000 });
  assert.equal(result.status, 1, `planted defects should fail the run:\n${result.stderr}\n${result.stdout}`);
  const report = JSON.parse(fs.readFileSync(path.join(scratch, 'report.json'), 'utf8'));
  assert.deepEqual(validate('report', report), []);
  const findings = fs.readFileSync(path.join(scratch, 'findings.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  for (const finding of findings) assert.deepEqual(validate('finding', finding), [], JSON.stringify(finding));
  const expected = [
    ['drift', 'container-content-drift'],
    ['spinner', 'persistent-spinner'],
    ['join', 'persistent-spinner'],
    ['chrome', 'chrome-over-text'],
    ['flicker', 'content-flicker'],
    ['jump', 'post-settle-jump'],
  ];
  for (const [step, detector] of expected) {
    const finding = findings.find((f) => f.check === 'filmstrip' && f.step === step && f.detector === detector);
    const strip = report.filmstrips.find((item) => item.step === step);
    assert.ok(finding && finding.pass === false && !finding.incomplete, `${step} should fail ${detector}\n${JSON.stringify(finding)}\n${traceFilmstrip(strip)}`);
    assert.ok(finding.evidence && fs.statSync(path.join(scratch, finding.evidence)).size > 0, `${step} ${detector} has a cropped evidence image`);
  }
  const jumpFinding = findings.find((finding) => finding.step === 'jump' && finding.detector === 'post-settle-jump');
  const jumpStrip = report.filmstrips.find((strip) => strip.step === 'jump');
  const jumpFrame = jumpStrip.frames.find((frame) => frame.index === jumpFinding.frame);
  const jumpBox = jumpFrame.geometry.elements.find((element) => element.selector === jumpFinding.selector).rect;
  const jumpImage = await inspectEvidenceImage(path.join(scratch, jumpFinding.evidence), jumpBox);
  assert.ok(jumpImage.width > 0 && jumpImage.height > 0, 'the jump crop decodes to a non-empty image');
  assert.ok(jumpImage.opaquePixels > 0, 'the jump crop contains visible image pixels');
  assert.ok(jumpImage.redPixels > 0 && jumpImage.redAtExpectedTop, 'the crop contains the red frame aligned to the jump box');
  assert.ok(findings.some((f) => f.step === 'live' && f.detector === 'persistent-spinner' && f.pass), 'a pulsing dot in a control is not a spinner');
  const clean = findings.filter((f) => f.check === 'filmstrip' && f.step === 'clean-initial');
  assert.equal(clean.length, 7);
  assert.ok(clean.every((f) => f.pass), 'the clean recorded state passes every detector');
  assert.ok(!findings.some((f) => f.step === 'coordinated' && f.detector === 'container-content-drift' && !f.pass), 'coordinated parent-child motion is not drift');
  assert.ok(findings.some((f) => f.step === 'accordion-reflow' && f.detector === 'container-content-drift' && f.pass),
    'normal accordion content reflow is not misclassified as visual separation');
  assert.ok(report.filmstrips.length > 0, 'transitions produce filmstrips without a rubric');
  const incomplete = report.filmstrips.filter((strip) => !strip.complete);
  assert.deepEqual(incomplete.map(({ step, errors, missedIntervals, truncated }) => ({ step, errors, missedIntervals, truncated })),
    [], `all captured transitions are complete; missed-interval trace:\n${incomplete.map(traceFilmstrip).join('\n')}`);
  assert.ok(report.filmstrips.some((strip) => strip.step === 'popup-continue' && strip.frames.some((frame) => frame.windowName === 'filmstrip-preview')), 'a declared journey step runs in the named popup');
  assert.ok(findings.some((f) => f.step === 'popup-done' && f.check === 'step' && f.pass), 'the named popup journey reaches its expected result');
  for (const step of ['chrome-behind', 'chrome-transparent']) {
    assert.ok(findings.some((f) => f.step === step && f.check === 'filmstrip' && f.detector === 'chrome-over-text' && f.pass),
      `${step} does not mistake geometric overlap for painted text occlusion`);
  }
  assert.ok(findings.some((f) => f.step === 'end' && f.check === 'errors' && !f.pass && f.measured.includes('popup fixture error')),
    'page errors from named popup windows are observed by the errors check');
  const packet = JSON.parse(fs.readFileSync(path.join(scratch, 'filmstrip-packet.json'), 'utf8'));
  assert.equal(packet.schema, 'flow-review-filmstrip-packet/0');
  assert.ok(packet.filmstrips.length > 0);
  for (const strip of packet.filmstrips) {
    assert.ok(strip.frames.length > 0);
    assert.deepEqual(strip.frames.map((frame) => frame.index), [...strip.frames.map((frame) => frame.index)].sort((a, b) => a - b));
    assert.ok(strip.contactSheet && fs.existsSync(path.join(scratch, strip.contactSheet)), 'contact sheet exists');
    assert.ok(strip.frames.every((frame) => frame.geometry), 'every ordered frame keeps geometry');
    assert.ok(strip.frames.filter((frame) => frame.imageRequired).every((frame) => frame.image && fs.existsSync(path.join(scratch, frame.image))),
      'finding-adjacent frame images exist');
    assert.equal(strip.packetComplete, true);
  }
  assert.deepEqual(report.evidence.dropped, { evidence: 0, moments: 0, bytes: 0, filmstripFrames: 0, contactSheets: 0 });
  fs.rmSync(scratch, { recursive: true, force: true });
});

test('CDP boot fixture starts its own browser when the old debugging port is occupied', { timeout: 30_000 }, async () => {
  const occupied = http.createServer((req, res) => { res.writeHead(503); res.end(); });
  occupied.listen(5310, '127.0.0.1');
  await once(occupied, 'listening');
  const child = spawn(process.execPath, ['test/fixtures/filmstrip/cdp-app.mjs'], { cwd: root });
  let stderr = '';
  child.stderr.on('data', (data) => { stderr += data; });
  const ended = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  try {
    const [line] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(20_000) }),
      ended.then(([code]) => { throw new Error(`fixture exited (${code}): ${stderr}`); }),
    ]);
    const { cdp } = JSON.parse(line);
    assert.notEqual(new URL(cdp).port, '5310');
    const version = await fetch(`${cdp}/json/version`, { signal: AbortSignal.timeout(3000) });
    assert.equal(version.status, 200);
    assert.ok((await version.json()).webSocketDebuggerUrl);
  } finally {
    lines.close();
    child.kill('SIGTERM');
    await ended;
    await new Promise((resolve) => occupied.close(resolve));
  }
});

test('CDP boot fixture waits for the whole debugging port, and says so when Chrome never writes one', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-review-debugging-port-'));
  const file = path.join(profile, 'DevToolsActivePort');
  try {
    let settled = false;
    const late = debuggingPort(profile, { timeoutMs: 20_000 }).finally(() => { settled = true; });
    for (const partial of [null, '', '53']) {
      if (partial !== null) fs.writeFileSync(file, partial);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(settled, false, `still waiting with ${JSON.stringify(partial)} written`);
    }
    fs.writeFileSync(file, '53211\n/devtools/browser/made-up');
    assert.equal(await late, 53211);

    fs.rmSync(file);
    await assert.rejects(debuggingPort(profile, { timeoutMs: 200 }), /wrote no whole debugging port/);
    let looks = 0;
    await assert.rejects(debuggingPort(profile, { timeoutMs: 20_000, running: () => (looks += 1) < 3 }), /Chrome exited before it wrote/);
    fs.writeFileSync(file, 'none\n');
    await assert.rejects(debuggingPort(profile, { timeoutMs: 20_000 }), /invalid debugging port: "none"/);
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test('CDP boot capture starts with app startup and continues a named-window journey', { timeout: 90_000 }, () => {
  fs.rmSync(cdpScratch, { recursive: true, force: true });
  const result = spawnSync(process.execPath, [
    'bin/flow-review.mjs', 'run', 'test/fixtures/filmstrip/cdp-boot.flow.json',
    '--engine', 'chromium', '--filmstrip', '--out', cdpScratch, '--evidence-max', 'none',
  ], { cwd: root, encoding: 'utf8', timeout: 85_000 });
  const boots = path.join(cdpScratch, 'findings.jsonl');
  const said = fs.existsSync(boots) ? fs.readFileSync(boots, 'utf8').split('\n').filter((line) => line.includes('"pass":false')).join('\n').slice(0, 4000) : '';
  assert.equal(result.status, 0, `clean CDP boot flow should pass:\n${result.stderr}\n${result.stdout}\n${said}`);
  const report = JSON.parse(fs.readFileSync(path.join(cdpScratch, 'report.json'), 'utf8'));
  assert.deepEqual(validate('report', report), []);
  const boot = report.filmstrips.find((strip) => strip.step === 'app-boot');
  assert.ok(boot && boot.complete && boot.packetComplete, 'app boot packet is complete');
  assert.ok(boot.bootAttachDelayMs >= 0, 'attach delay from app process launch is explicit');
  assert.ok(boot.frames.some((frame) => frame.url === 'about:blank'), 'boot starts before app navigation');
  assert.ok(boot.frames.some((frame) => frame.url.endsWith('/boot.html') && frame.windowName === 'boot-preview'),
    `the named app page is sampled while booting: ${JSON.stringify({ frames: boot.frames.map((frame) => [frame.windowName, frame.url, frame.screenshotAtMs, frame.pageTimeMs]), notices: boot.notices })}`);
  assert.ok(report.filmstrips.some((strip) => strip.step === 'boot-action' && strip.frames.some((frame) => frame.windowName === 'boot-preview')));
  const findings = fs.readFileSync(path.join(cdpScratch, 'findings.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(findings.some((finding) => finding.step === 'boot-done' && finding.check === 'step' && finding.pass));
  fs.rmSync(cdpScratch, { recursive: true, force: true });
});

test('the README demo finds the faint line and the post-settle hop', { timeout: 90_000 }, () => {
  const out = path.join(root, '.scratch/test-filmstrip-demo');
  fs.rmSync(out, { recursive: true, force: true });
  const result = spawnSync(process.execPath, [
    'bin/flow-review.mjs', 'run', 'examples/lantern-bakery/order.flow.json',
    '--engine', 'chromium', '--filmstrip', '--out', out,
  ], { cwd: root, encoding: 'utf8', timeout: 85_000 });
  assert.equal(result.status, 0, `the demo flow is advisory:\n${result.stderr}\n${result.stdout}`);
  const findings = fs.readFileSync(path.join(out, 'findings.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const failing = findings.filter((finding) => !finding.pass);
  assert.ok(failing.some((finding) => finding.check === 'contrast' && finding.selector === '.sold-out'));
  const demoTrace = () => {
    const strip = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8')).filmstrips?.find((s) => s.step === 'add-bun');
    if (!strip) return 'no add-bun filmstrip';
    const pickup = (geometry) => (geometry?.elements ?? []).find((e) => e.selector?.includes('pickup'))?.rect?.y;
    return [
      `transition=${strip.transitionWindowMs} postSettle=${strip.postSettleWindowMs} errors=${JSON.stringify(strip.errors)}`,
      ...strip.frames.map((f) => `frame ${f.index} ${f.phase} geom=${f.geometryAtMs} pickup y=${pickup(f.geometry)}`),
      ...strip.settleGeometry.map((o) => `settle ${o.atMs} pickup y=${pickup(o.geometry)}`),
      ...strip.endpoints.map((o) => `endpoint ${o.atMs} pickup y=${pickup(o.geometry)}`),
    ].join('\n');
  };
  assert.ok(failing.some((finding) => finding.detector === 'post-settle-jump' && finding.geometryDelta === 44),
    `${JSON.stringify(findings.filter((finding) => finding.detector === 'post-settle-jump'))}\n${demoTrace()}`);
  assert.equal(failing.every((finding) => finding.check === 'contrast' || finding.detector === 'post-settle-jump'), true);
  fs.rmSync(out, { recursive: true, force: true });
});

test('a step settles on the page, so a busy test process does not move its settle point later', { timeout: 20_000 }, async () => {
  const browser = await launchBrowser(chromium, launchOptionsFor('chromium'));
  try {
    const page = await browser.newPage();
    await page.setContent('<style>@keyframes in { from { opacity: 0 } to { opacity: 1 } }</style><p style="animation: in 200ms">Fading in</p>');
    const pageOrigin = await page.evaluate(() => performance.timeOrigin);
    const pending = settle(page);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The test process is held, as on a busy runner (#606), long enough for the page to settle even on a slow machine
    // (on a loaded Mac its frames came 30-110 ms apart and it settled up to 680 ms in, #615). Both clocks count from
    // the epoch, so the page's settle time compares with the moment the hold ended. A settle timed by the process comes after it.
    const held = performance.now();
    while (performance.now() - held < 2000);
    const heldUntil = performance.timeOrigin + performance.now();
    const settled = await pending;
    assert.ok(Number.isFinite(settled?.at), `settle reports when the page settled: ${JSON.stringify(settled)}`);
    const early = heldUntil - (pageOrigin + settled.at);
    assert.ok(early > 500, `the page settled ${Math.round(early)} ms before the held process could read it`);
  } finally {
    await browser.close();
  }
});

test('a change after the page settled is a post-settle jump, though the test process learned of the settle late', { timeout: 20_000 }, async () => {
  const browser = await launchBrowser(chromium, launchOptionsFor('chromium'));
  try {
    const page = await browser.newPage();
    await page.setContent('<main><p id="note" style="margin-top: 20px">Collect at the blue door.</p></main>');
    const { findings } = await captureTransition({
      page, browser, outDir: incompleteScratch, step: 'hop',
      action: async ({ settled }) => {
        // The page has settled; 300 ms later the note hops 44 px. The test process is held for 700 ms, past the hop,
        // so the action ends after it (#606): only the page's own clock places the hop after the settle point.
        const at = await page.evaluate(() => {
          setTimeout(() => { document.querySelector('#note').style.marginTop = '64px'; }, 300);
          return { at: performance.now(), documentId: window.__fr?.doc ?? (window.__flowReviewDocument ??= Math.random().toString(36).slice(2)) };
        });
        settled(page, at);
        const held = performance.now();
        while (performance.now() - held < 700);
      },
      intervalMs: 100, observationMs: 400, maxWindowMs: 3000,
    });
    const jump = findings.find((finding) => finding.detector === 'post-settle-jump');
    assert.equal(jump?.pass, false, `the hop is a post-settle jump: ${JSON.stringify(jump)}`);
    assert.equal(jump.geometryDelta, 44);
  } finally {
    await browser.close();
  }
});

test('a screencast picture is matched with the page that had painted when it was taken', () => {
  const shown = (pages, at, receivedAt = at) => pageShown([{ name: 'a', paintedAt: -Infinity }, ...pages], { at, receivedAt }).name;
  const b = { name: 'b', paintedAt: 160, paintSeenAt: 170 };
  assert.deepEqual([90, 157, 158.5, 159.5, 160, 200].map((at) => shown([b], at)), ['a', 'a', 'a', 'b', 'b', 'b'], 'the page before stays on screen until the next has painted');
  assert.equal(shown([b], 150, 900), 'a', 'however late the picture comes in');
  assert.equal(shown([{ name: 'redirects' }], 500), 'a', 'a page left before it painted was never on screen');
  assert.equal(shown([{ name: 'redirects' }, b], 150), 'a');
  assert.equal(shown([{ name: 'redirects' }, b], 200), 'b');
  assert.deepEqual([290, 310].map((at) => shown([b, { name: 'unread', paintSeenAt: 300 }], at)), ['b', 'unread'], 'a page left before it could say when it painted counts from when the browser told of it');
});

test('a screencast picture can show a page the browser told of after it, but only once that page had opened', () => {
  const a = { name: 'a', receivedAt: -Infinity };
  const newest = (page, at, receivedAt) => newestPage([a, page], { at, receivedAt }).name;
  const b = { name: 'b', openedAt: 800, receivedAt: 930 };
  assert.equal(newest(b, 850, 900), 'b', 'open when the picture was taken, though told of later');
  assert.equal(newest(b, 760, 900), 'a', 'the page before stays on screen while the next one is still loading');
  assert.equal(newest(b, 760, 940), 'a', 'however late the picture comes in');
  assert.equal(newest({ name: 'unread', receivedAt: 930 }, 850, 940), 'unread', 'a page that never said when it opened counts from when the browser told of it');
  assert.equal(newest({ name: 'restored', receivedAt: 905 }, 620, 900), 'a', 'a page brought back counts from when the browser told of it');
});

test("a page's clock is compared with its browser's, which can be on another machine", () => {
  const here = clockAhead(1000, 1000, 1002);
  const elsewhere = clockAhead(1300, 1000, 1002);
  assert.equal(sameClock(clockAhead(5000, 4990, 5400), here), true, 'a slow answer is no sign of another clock');
  assert.equal(sameClock(clockAhead(5300, 5000, 5005), elsewhere), true, 'the browser is 300 ms ahead, and so is the page');
  assert.equal(sameClock(clockAhead(5300, 5000, 5005), here), false);
  assert.equal(sameClock(clockAhead(0, 5000, 5005), here), false, 'a page that set its own clock');
});

test('a page that opens while the screencast starts is the one its pictures show', { timeout: 60_000 }, async () => {
  const browser = await launchBrowser(chromium, launchOptionsFor('chromium'));
  const outDir = path.join(root, '.scratch/test-filmstrip-screencast-attach');
  const url = (name) => `data:text/html,<!doctype html><title>${name}</title><main><h1>${name}</h1></main>`;
  try {
    for (const method of ['Page.enable', 'Page.getFrameTree', 'Page.setLifecycleEventsEnabled']) {
      const context = await browser.newContext({ viewport: { width: 390, height: 240 } });
      await context.addInitScript(PAGE_SCRIPT);
      const page = await context.newPage();
      await page.goto(url('One'));
      const original = context.newCDPSession;
      context.newCDPSession = async (target) => {
        const session = await original.call(context, target);
        const send = session.send.bind(session);
        session.send = async (name, params) => {
          if (name === method) await page.goto(url('Two'));
          return send(name, params);
        };
        return session;
      };
      const { record } = await captureTransition({ page, browser, outDir, step: 'attach', intervalMs: 100, observationMs: 200, action: async () => {} });
      const frames = record.frames.filter((frame) => frame.captureMethod === 'cdp-screencast');
      assert.ok(frames.length, `${method}: ${JSON.stringify(record.notices)}`);
      for (const frame of frames) {
        assert.deepEqual([frame.url, frame.geometry?.elements.some((element) => element.label === 'Two')], [page.url(), true], method);
      }
      await context.close();
    }
  } finally {
    await browser.close();
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('a picture of a page that has painted nothing is told from any other', () => {
  const png = (color, filter = 0, last = color) => {
    const chunk = (type, body) => {
      const size = Buffer.alloc(4);
      size.writeUInt32BE(body.length);
      return Buffer.concat([size, Buffer.from(type), body, Buffer.alloc(4)]);
    };
    // Two rows of two pixels. Filtered from what is left of or above it, a pixel like the others is all zeros.
    const same = [0, 0, 0];
    const rows = filter === 2 ? [0, ...color, ...color, 2, ...same, ...same]
      : filter ? [filter, ...color, ...same, filter, ...(filter === 4 ? same : color), ...same]
        : [0, ...color, ...color, 0, ...color, ...last];
    return Buffer.concat([Buffer.alloc(8), chunk('IHDR', Buffer.from([0, 0, 0, 2, 0, 0, 0, 2, 8, 2, 0, 0, 0])), chunk('IDAT', deflateSync(Buffer.from(rows))), chunk('IEND', Buffer.alloc(0))]);
  };
  const white = [255, 255, 255];
  for (const filter of [0, 1, 2, 4]) assert.equal(blankPicture(png(white, filter)), true, `filter ${filter}`);
  assert.equal(blankPicture(png([18, 18, 18])), true, 'a dark scheme\'s');
  assert.equal(blankPicture(png([255, 0, 0])), false);
  assert.equal(blankPicture(png(white, 0, [255, 255, 254])), false);
  // The picture taken as a page paints is of the page it looks like.
  const [red, nearRed, blue] = [[255, 0, 0], [250, 0, 0], [0, 0, 255]].map((color) => png(color));
  assert.equal(likerNext(nearRed, red, blue), false);
  assert.equal(likerNext(nearRed, blue, red), true);
  assert.equal(likerNext(red, red, red), false, 'with nothing to tell them apart, the page before stays');
  const early = (before, after) => showsPaint({ data: nearRed, before: before && { at: 80, data: before }, after: after && { at: after[0], data: after[1] }, paintedAt: 100 });
  assert.equal(early(blue, null), true, 'a page that stays still sends one picture');
  assert.equal(early(nearRed, null), false, 'the same picture again is of the page before');
  assert.equal(early(blue, [110, red]), true);
  assert.equal(early(red, [110, blue]), false);
  assert.equal(early(blue, [97, red]), false, 'only the last picture before the paint can show it');
});

test('a screencast picture keeps its own page\'s geometry when others open before it is read', { timeout: 60_000 }, async () => {
  const browser = await launchBrowser(chromium, launchOptionsFor('chromium'));
  const context = await browser.newContext({ viewport: { width: 390, height: 240 }, deviceScaleFactor: 1 });
  const outDir = path.join(root, '.scratch/test-filmstrip-screencast-navigates');
  fs.rmSync(outDir, { recursive: true, force: true });
  const colors = { One: [255, 0, 0], Two: [0, 0, 255], Three: [0, 128, 0], Later: [128, 0, 128] };
  // 'Hop' sends the browser on to 'Three' before it has painted anything.
  // 'Later' is blank for longer than the browser keeps the page before on screen.
  // Each page moves its heading every frame, so the screencast sends a picture of every frame.
  const server = http.createServer((request, response) => {
    const name = request.url.slice(1);
    response.setHeader('content-type', 'text/html');
    if (name === 'Hop') return void response.end('<!doctype html><title>Hop</title><script>location.replace("/Three")</script>');
    const show = `document.body.style.cssText = 'margin:0;background:rgb(${colors[name] ?? '0,0,0'})';
      document.body.innerHTML = '<main><h1 id="h">${name}</h1></main>';
      let n = 0; const step = () => { h.style.marginLeft = (n++ % 60) + 'px'; requestAnimationFrame(step); }; step();`;
    response.end(`<!doctype html><html lang="en"><title>${name}</title><body><script>${name === 'Later' ? `setTimeout(() => { ${show} }, 2500)` : show}</script></body></html>`);
  }).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const url = (name) => `http://127.0.0.1:${server.address().port}/${name}`;
    await context.addInitScript(PAGE_SCRIPT);
    const page = await context.newPage();
    await page.goto(url('One'));
    const pictures = new Map();
    const original = context.newCDPSession;
    context.newCDPSession = async (target) => {
      const session = await original.call(context, target);
      const on = session.on.bind(session);
      session.on = (event, handler) => on(event, (frame) => {
        if (event === 'Page.screencastFrame') pictures.set(frame.metadata.timestamp, frame.data);
        handler(frame);
      });
      return session;
    };
    // A slow machine reads each picture's geometry late (#1100): here, not until the last page is up.
    const evaluate = page.evaluate.bind(page);
    let arrive;
    let arrived = Promise.resolve();
    page.evaluate = (fn, arg) => (arg === 'drain' ? arrived.then(() => evaluate(fn, arg)) : evaluate(fn, arg));
    const pictureAfter = async (count) => { while (pictures.size <= count && !page.isClosed()) await new Promise((resolve) => setTimeout(resolve, 10)); };
    const { record } = await captureTransition({
      page, browser, outDir, step: 'navigates', intervalMs: 100, observationMs: 200, maxWindowMs: 40_000,
      action: async () => {
        arrived = new Promise((resolve) => { arrive = resolve; });
        try {
          await pictureAfter(pictures.size + 3);
          // A move within the page is still the same page, at another address.
          await evaluate(() => history.pushState(null, '', '/Settings'));
          for (const name of ['Two', 'Hop', 'Later']) {
            await pictureAfter(pictures.size + 3);
            await evaluate((url) => { history.replaceState(null, '', '#leaving'); location.href = url; }, url(name));
            await page.waitForURL(url(name === 'Hop' ? 'Three' : name));
            await evaluate(() => new Promise((resolve) => { new PerformanceObserver(resolve).observe({ type: 'paint', buffered: true }); }));
          }
          await pictureAfter(pictures.size + 3);
        } finally {
          arrive();
        }
      },
    });
    const decoder = await context.newPage();
    const shown = (data) => decoder.evaluate(async ({ data, colors }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const drawing = canvas.getContext('2d');
      drawing.drawImage(image, 0, 0);
      const pixel = drawing.getImageData(canvas.width - 5, canvas.height - 5, 1, 1).data;
      return Object.keys(colors).find((name) => colors[name].every((value, i) => Math.abs(value - pixel[i]) < 40)) ?? 'none';
    }, { data, colors });
    assert.equal(record.captureMethod, 'cdp-screencast');
    assert.deepEqual(record.errors, []);
    const rows = [];
    for (const frame of record.frames) {
      const heading = frame.geometry?.elements.find((element) => element.label in colors)?.label;
      rows.push({ picture: await shown(pictures.get(frame.captureTimestamp)), geometry: heading ?? 'none', address: new URL(frame.url).pathname.slice(1).replace('Settings', 'One') });
    }
    assert.ok(record.frames.some((frame) => frame.url.includes('/Settings')), 'a picture keeps the address its page had moved to');
    assert.ok(record.notices.some((notice) => /of a page that had been left/.test(notice)), JSON.stringify(record.notices));
    const painted = rows.filter((row) => row.picture !== 'none');
    assert.deepEqual([...new Set(painted.map((row) => row.picture))], ['One', 'Two', 'Three', 'Later'], 'each page is in the strip');
    assert.deepEqual(painted.filter((row) => row.geometry !== row.picture || row.address !== row.picture), [], 'every picture has its own page\'s geometry and address');
    // A slow machine can show the others blank for a moment too.
    const blank = rows.slice(rows.findLastIndex((row) => row.picture === 'Three')).filter((row) => row.picture === 'none');
    assert.ok(blank.length, 'the last page is blank before it paints');
    assert.deepEqual(blank.filter((row) => row.geometry !== 'none' || row.address !== 'Later'), [], 'a blank picture is of the page that has painted nothing yet');
  } finally {
    server.close();
    await browser.close();
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('a popup window\'s screencast records the popup, not the page that opened it', { timeout: 20_000 }, async () => {
  const browser = await launchBrowser(chromium, launchOptionsFor('chromium'));
  try {
    const page = await browser.newPage();
    await page.setContent('<main><p>Opener content</p></main>');
    const popupHtml = '<style>@keyframes turn { to { transform: rotate(1turn) } }</style>'
      + '<main><p>Popup content</p><i style="display: inline-block; animation: turn 1s linear infinite">.</i></main>';
    const { record } = await captureTransition({
      page, browser, outDir: incompleteScratch, step: 'popup',
      action: async () => {
        const popup = page.waitForEvent('popup');
        await page.evaluate((html) => { const w = window.open('', 'preview'); w.document.write(html); w.document.close(); }, popupHtml);
        await (await popup).waitForLoadState();
        await new Promise((resolve) => setTimeout(resolve, 800));
      },
      intervalMs: 100, observationMs: 400, maxWindowMs: 3000,
    });
    const texts = (frame) => (frame.geometry?.elements ?? []).map((element) => element.text);
    const popupFrames = record.frames.filter((frame) => frame.windowName === 'preview' && frame.geometry);
    assert.ok(popupFrames.length > 0, `the popup has frames with geometry: ${JSON.stringify(record.frames.map((f) => [f.windowName, f.captureMethod, texts(f)]))}`);
    for (const frame of popupFrames) {
      assert.ok(texts(frame).includes('Popup content') && !texts(frame).includes('Opener content'),
        `popup frame ${frame.index} (${frame.captureMethod}) shows ${JSON.stringify(texts(frame))}`);
    }
    for (const frame of record.frames.filter((f) => f.windowName !== 'preview' && f.geometry)) {
      assert.ok(!texts(frame).includes('Popup content'), `opener frame ${frame.index} shows ${JSON.stringify(texts(frame))}`);
    }
  } finally {
    await browser.close();
  }
});

test('a window opened during a step is spaced for too, so its captures do not push the strip past its slots', { timeout: 30_000 }, async () => {
  const browser = await launchBrowser(chromium, launchOptionsFor('chromium'));
  try {
    const page = await browser.newPage();
    await page.setContent('<main><p>Opener content</p></main>');
    const context = page.context();
    context.newCDPSession = async () => { throw new Error('CDP intentionally unavailable for interval-sampler test'); };
    // Each capture takes about 130 ms, as a WebKit screenshot can on a busy runner (#607): it holds the page's main
    // thread for 120 ms, so no frame is drawn meanwhile, and returns a stand-in image. One window's capture fits a 200 ms
    // slot; two don't.
    const image = await page.screenshot({ clip: { x: 0, y: 0, width: 8, height: 8 } });
    const slowCaptures = (p) => {
      p.screenshot = async () => {
        await p.evaluate(() => { const end = performance.now() + 120; while (performance.now() < end); });
        return image;
      };
    };
    slowCaptures(page);
    context.on('page', slowCaptures);
    const { record } = await captureTransition({
      page, browser, outDir: incompleteScratch, step: 'popup',
      action: async () => {
        const popup = page.waitForEvent('popup');
        await page.evaluate(() => { const w = window.open('', 'preview'); w.document.write('<main><p>Popup content</p></main>'); w.document.close(); });
        await (await popup).waitForLoadState();
        await new Promise((resolve) => setTimeout(resolve, 1500));
      },
      intervalMs: 200, observationMs: 800, maxWindowMs: 3000,
    });
    const slots = JSON.stringify(record.frames.map((f) => [f.window, f.scheduledMs, f.sampleTiming?.image?.startMs, f.sampleTiming?.image?.endMs]));
    assert.ok(record.frames.some((frame) => frame.windowName === 'preview'), 'the popup is captured');
    assert.ok(record.effectiveIntervalMs >= 400, `two captures of about 130 ms need more than one 200 ms slot: sampled every ${record.effectiveIntervalMs} ms`);
    assert.deepEqual({ missed: record.missedIntervals, sampleOnly: record.sampleOnlyIntervals }, { missed: 0, sampleOnly: 0 },
      `every scheduled interval got a screenshot of every window: ${slots}`);
    assert.ok(record.notices.some((n) => n.includes(`sampled every ${record.effectiveIntervalMs} ms`)), JSON.stringify(record.notices));
    assert.equal(record.complete, true, JSON.stringify(record.errors));
  } finally {
    await browser.close();
  }
});

test('a screenshot slower than the interval spaces the strip instead of leaving it incomplete', { timeout: 20_000 }, async () => {
  const browser = await launchBrowser(chromium, launchOptionsFor('chromium'));
  try {
    const page = await browser.newPage();
    await page.setContent('<main><p>Visible content</p></main>');
    const context = page.context();
    context.newCDPSession = async () => { throw new Error('CDP intentionally unavailable for interval-sampler test'); };
    const screenshot = page.screenshot.bind(page);
    page.screenshot = async (options) => {
      await new Promise((resolve) => setTimeout(resolve, 90));
      return screenshot(options);
    };
    const slow = await captureTransition({
      page, browser, outDir: incompleteScratch, step: 'slow', action: () => new Promise((resolve) => setTimeout(resolve, 500)),
      intervalMs: 40, observationMs: 400, maxWindowMs: 1000,
    });
    assert.ok(slow.record.effectiveIntervalMs > 40, 'the interval follows what one capture costs');
    assert.equal(slow.record.missedIntervals, 0, JSON.stringify(slow.record.errors));
    assert.ok(slow.record.notices.some((n) => /sampled every/.test(n)));
  } finally {
    await browser.close();
  }
});
