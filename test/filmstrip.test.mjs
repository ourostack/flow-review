import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from 'playwright';
import { launchBrowser } from '../lib/browser.mjs';
import { launchOptionsFor } from '../lib/engines.mjs';
import { analyzeFilmstrip, captureTransition, waitForFilmstripSlot } from '../lib/filmstrip.mjs';
import { validate } from '../lib/schema.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = path.join(root, 'test/fixtures/filmstrip');
const scratch = path.join(root, '.scratch/test-filmstrip');
const cdpScratch = path.join(root, '.scratch/test-filmstrip-cdp');
const incompleteScratch = path.join(root, '.scratch/test-filmstrip-incomplete');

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

test('capture reports a genuinely missed interval and a transition past its limit', { timeout: 20_000 }, async () => {
  const engine = process.env.FLOW_REVIEW_ENGINE === 'webkit' ? 'webkit' : 'chromium';
  const browser = await launchBrowser(engine === 'webkit' ? webkit : chromium, launchOptionsFor(engine));
  try {
    const page = await browser.newPage();
    await page.setContent('<main><p>Visible content</p></main>');
    const screenshot = page.screenshot.bind(page);
    let calls = 0;
    page.screenshot = async (options) => {
      if (++calls === 2) await new Promise((resolve) => setTimeout(resolve, 180));
      return screenshot(options);
    };
    const missed = await captureTransition({
      page, browser, outDir: incompleteScratch, step: 'missed', action: () => {},
      intervalMs: 40, observationMs: 400, maxWindowMs: 200,
    });
    assert.ok(missed.record.missedIntervals > 0, JSON.stringify(missed.record.errors));
    assert.equal(missed.record.complete, false);
    assert.ok(missed.findings.some((finding) => finding.detector === 'capture' && finding.incomplete));

    page.screenshot = screenshot;
    const timeout = await captureTransition({
      page, browser, outDir: incompleteScratch, step: 'timeout',
      action: () => new Promise((resolve) => setTimeout(resolve, 300)),
      intervalMs: 40, observationMs: 100, maxWindowMs: 80,
    });
    assert.equal(timeout.record.truncated, true);
    assert.equal(timeout.record.complete, false);
    assert.ok(timeout.findings.some((finding) => finding.detector === 'capture' && finding.incomplete));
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

test('opt-in run emits a standalone complete packet and records real defects and named windows', { timeout: 90_000 }, () => {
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
    ['chrome', 'chrome-over-text'],
    ['flicker', 'content-flicker'],
    ['jump', 'post-settle-jump'],
  ];
  for (const [step, detector] of expected) {
    const finding = findings.find((f) => f.check === 'filmstrip' && f.step === step && f.detector === detector);
    assert.ok(finding && finding.pass === false && !finding.incomplete, `${step} should fail ${detector}`);
    assert.ok(finding.evidence && fs.statSync(path.join(scratch, finding.evidence)).size > 0, `${step} ${detector} has a cropped evidence image`);
  }
  const clean = findings.filter((f) => f.check === 'filmstrip' && f.step === 'clean-initial');
  assert.equal(clean.length, 5);
  assert.ok(clean.every((f) => f.pass), 'the clean recorded state passes every detector');
  assert.ok(!findings.some((f) => f.step === 'coordinated' && f.detector === 'container-content-drift' && !f.pass), 'coordinated parent-child motion is not drift');
  assert.ok(findings.some((f) => f.step === 'accordion-reflow' && f.detector === 'container-content-drift' && f.pass),
    'normal accordion content reflow is not misclassified as visual separation');
  assert.ok(report.filmstrips.length > 0, 'transitions produce filmstrips without a rubric');
  const incomplete = report.filmstrips.filter((strip) => !strip.complete);
  assert.deepEqual(incomplete.map(({ step, errors, missedIntervals, truncated }) => ({ step, errors, missedIntervals, truncated })),
    [], 'all captured transitions are complete');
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
    assert.ok(strip.frames.every((frame) => frame.image && fs.existsSync(path.join(scratch, frame.image))), 'all ordered frame images exist');
    assert.equal(strip.packetComplete, true);
  }
  assert.deepEqual(report.evidence.dropped, { evidence: 0, moments: 0, bytes: 0, filmstripFrames: 0, contactSheets: 0 });
  fs.rmSync(scratch, { recursive: true, force: true });
});

test('CDP boot capture starts with app startup and continues a named-window journey', { timeout: 90_000 }, () => {
  fs.rmSync(cdpScratch, { recursive: true, force: true });
  const result = spawnSync(process.execPath, [
    'bin/flow-review.mjs', 'run', 'test/fixtures/filmstrip/cdp-boot.flow.json',
    '--engine', 'chromium', '--filmstrip', '--out', cdpScratch, '--evidence-max', 'none',
  ], { cwd: root, encoding: 'utf8', timeout: 85_000 });
  assert.equal(result.status, 0, `clean CDP boot flow should pass:\n${result.stderr}\n${result.stdout}`);
  const report = JSON.parse(fs.readFileSync(path.join(cdpScratch, 'report.json'), 'utf8'));
  assert.deepEqual(validate('report', report), []);
  const boot = report.filmstrips.find((strip) => strip.step === 'app-boot');
  assert.ok(boot && boot.complete && boot.packetComplete, 'app boot packet is complete');
  assert.ok(boot.bootAttachDelayMs >= 0, 'attach delay from app process launch is explicit');
  assert.ok(boot.frames.some((frame) => frame.url === 'about:blank'), 'boot starts before app navigation');
  assert.ok(boot.frames.some((frame) => frame.url.endsWith('/boot.html') && frame.windowName === 'boot-preview'), 'the named app page is sampled while booting');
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
  assert.ok(failing.some((finding) => finding.detector === 'post-settle-jump' && finding.geometryDelta === 44));
  assert.equal(failing.every((finding) => finding.check === 'contrast' || finding.detector === 'post-settle-jump'), true);
  fs.rmSync(out, { recursive: true, force: true });
});
