import assert from 'node:assert/strict';
import test from 'node:test';
import { launchBrowser } from '../lib/browser.mjs';
import { skeletonDwell, motionSpan, settleTime, stalls, sampleChecks, startSampler } from '../lib/sample-checks.mjs';

const at = (t, skel = 0, anim = []) => ({ t, skel, anim, text: 10, r: {} });
const run = (from, to, step, make) => { const a = []; for (let t = from; t <= to; t += step) a.push(make(t)); return a; };

test('skeletonDwell: a skeleton shown 850 ms fails, one shown 80 ms passes', () => {
  const slow = [...run(0, 400, 16, (t) => at(t)), ...run(416, 1266, 16, (t) => at(t, 6)), ...run(1282, 1400, 16, (t) => at(t))];
  const [f] = skeletonDwell(slow);
  assert.ok(f.ms > 800 && f.rows === 6);
  const quick = [...run(0, 100, 16, (t) => at(t)), ...run(112, 192, 16, (t) => at(t, 3)), ...run(208, 400, 16, (t) => at(t))];
  assert.ok(skeletonDwell(quick).every((f) => f.pass));
});

test('motionSpan: a loop that never pauses fails, a 200 ms fade passes', () => {
  const loop = run(0, 3000, 16, (t) => at(t, 0, ['opacity:1600']));
  assert.equal(motionSpan(loop)[0].animations[0], 'opacity:1600');
  const fade = [...run(0, 200, 16, (t) => at(t, 0, ['opacity:150'])), ...run(216, 1000, 16, (t) => at(t))];
  assert.ok(motionSpan(fade).every((f) => f.pass));
});

test('settleTime: still loading past the budget fails', () => {
  const late = settleTime(run(0, 4000, 16, (t) => at(t, t < 3500 ? 4 : 0)))[0];
  assert.ok(!late.pass && late.ms > 3000);
  assert.ok(settleTime(run(0, 4000, 16, (t) => at(t, t < 500 ? 4 : 0)))[0].pass);
});

test('settleTime: a page still loading at the last sample fails even inside the budget', () => {
  const [f] = settleTime(run(0, 1000, 16, (t) => at(t, 4)));
  assert.equal(f.pass, false);
  assert.equal(f.measured, 'never settled');
});

test('stalls: a 600 ms gap between samples is a frozen main thread', () => {
  const s = [at(0), at(16), at(32), at(632), at(648)];
  assert.deepEqual(stalls(s).map((f) => f.ms), [600]);
  assert.ok(stalls(run(0, 500, 16, (t) => at(t))).every((f) => f.pass));
});

test('a one-frame run reads as one frame, not 0 ms', () => {
  const s = [at(0), at(16, 5), at(32), at(48)];
  assert.equal(skeletonDwell(s, { maxMs: 0 })[0].ms, 16);
  const last = [at(0), at(16), at(32, 5)];
  assert.equal(skeletonDwell(last, { maxMs: 0 })[0].ms, 16);
});

test('motionSpan: reduced motion uses a 100 ms limit, so a 250 ms fade fails only there', () => {
  const fade = [...run(0, 240, 16, (t) => at(t, 0, ['opacity:250'])), ...run(256, 600, 16, (t) => at(t))];
  assert.ok(motionSpan(fade).every((f) => f.pass));
  assert.equal(motionSpan(fade, { reducedMotion: true })[0].pass, false);
});

test('findings follow the Finding shape and sampleChecks runs all four', () => {
  const s = [...run(0, 400, 16, (t) => at(t)), ...run(416, 1266, 16, (t) => at(t, 6)), ...run(1282, 1400, 16, (t) => at(t))];
  const out = sampleChecks(s);
  assert.deepEqual([...new Set(out.map((f) => f.check))], ['skeletonDwell', 'motionSpan', 'settleTime', 'stalls']);
  const bad = out.find((f) => !f.pass);
  assert.ok(bad.check === 'skeletonDwell' && bad.threshold && bad.label && bad.fix && typeof bad.measured === 'number');
});

/**
 * Waits until the page's sampler has several samples, the last at least `ms` in, because a busy machine draws few frames
 * in any fixed time. The page counts its own frames meanwhile: the sampler takes one sample a frame, so far fewer samples
 * than frames means it's skipping them, however slowly the machine draws.
 */
async function sampled(page, ms = 0) {
  const seen = await page.evaluate((ms) => new Promise((resolve) => {
    const from = window.__frSamples.length;
    let frames = 0;
    const count = () => {
      frames += 1;
      const samples = window.__frSamples.length - from;
      if ((samples > 4 && window.__frSamples.at(-1).t >= ms) || frames > 600) resolve({ samples, frames });
      else requestAnimationFrame(count);
    };
    requestAnimationFrame(count);
  }), ms);
  assert.ok(seen.samples >= seen.frames / 3, `${seen.samples} samples in ${seen.frames} frames`);
}

test('startSampler records frames in a page and stop() returns them', { timeout: 60_000 }, async () => {
  const { chromium } = await import('playwright');
  const browser = await launchBrowser(chromium).catch(() => null);
  if (!browser) return;
  try {
    const page = await browser.newPage();
    await page.setContent('<div id=a>hello</div><div class=skeleton></div>');
    const sampler = await startSampler(page);
    await sampled(page);
    const samples = await sampler.stop();
    assert.ok(samples.length > 3 && samples[0].skel === 1 && samples[0].text > 0);
  } finally { await browser.close(); }
});

test('startSampler + motionSpan({ reducedMotion }) catches a running CSS loop; a second start keeps one loop', { timeout: 60_000 }, async () => {
  const { chromium } = await import('playwright');
  const browser = await launchBrowser(chromium).catch(() => null);
  if (!browser) return;
  try {
    const page = await browser.newPage();
    await page.setContent('<style>@keyframes p{from{opacity:.4}to{opacity:1}}#a{animation:p 1.6s infinite}</style><div id=a>hi</div>');
    // The test's own animation-frame loop counts the frames the page draws. One sampling loop takes at most one sample per
    // frame; two would take two. Close timestamps don't tell them apart: a busy runner can run one frame's after-paint
    // sample just as the next frame starts, and that frame's sample follows it within a millisecond (#604).
    await page.evaluate(() => { window.__frames = 0; const count = () => { window.__frames++; requestAnimationFrame(count); }; requestAnimationFrame(count); });
    await startSampler(page);
    const framesBefore = await page.evaluate(() => window.__frames);
    const sampler = await startSampler(page);
    await sampled(page, 500);
    const samples = await sampler.stop();
    const frames = await page.evaluate(() => window.__frames) - framesBefore;
    assert.ok(samples.length > 3 && samples.length <= frames, `one sampling loop, not two: ${samples.length} samples over ${frames} frames`);
    assert.ok(samples.some((s) => s.anim.some((x) => x.endsWith(':loop'))));
    const out = motionSpan(samples, { reducedMotion: true });
    assert.ok(out.some((f) => !f.pass), 'a looping animation fails under reduced motion');
    await page.goto('about:blank');
    assert.deepEqual(await sampler.stop(), []);
  } finally { await browser.close(); }
});

test('startSampler({ boot }) samples the page a navigation loads', { timeout: 60_000 }, async () => {
  const { chromium } = await import('playwright');
  const browser = await launchBrowser(chromium).catch(() => null);
  if (!browser) return;
  try {
    const page = await browser.newPage();
    const sampler = await startSampler(page, { boot: true });
    await page.goto('data:text/html,<div class=skeleton>loading</div>');
    await sampled(page);
    const samples = await sampler.stop();
    assert.ok(samples.length > 3, `got ${samples.length} samples`);
    assert.equal(samples[0].skel, 1);
  } finally { await browser.close(); }
});

test('stop() reports the last state of a page that has stopped drawing frames, once', { timeout: 60_000 }, async () => {
  const { chromium } = await import('playwright');
  const browser = await launchBrowser(chromium).catch(() => null);
  if (!browser) return;
  try {
    const page = await browser.newPage();
    await page.setContent('<div id=a class=skeleton></div>');
    const sampler = await startSampler(page);
    await sampled(page);
    // The page's frames stop, as a busy machine can hold them (#1093); then the skeleton goes.
    await page.evaluate(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => { window.requestAnimationFrame = () => 0; setTimeout(resolve, 50); }));
      document.getElementById('a').remove();
    });
    const samples = await sampler.stop();
    assert.equal(samples.at(-1).skel, 0, 'the last sample is from after the change');
    assert.equal(samples.at(-2).skel, 1, 'which no frame drew');
    assert.equal((await sampler.stop()).length, samples.length, 'a second stop adds nothing');
  } finally { await browser.close(); }
});
