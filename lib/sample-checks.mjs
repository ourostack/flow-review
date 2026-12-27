// Checks on an in-page sampler's per-frame samples: { t (ms), skel (skeleton rows on screen), anim (running animations,
// "property:ms" each), text, r (rects) }. They need no pictures, so they run in milliseconds on any journey a sampler recorded.

const spans = (samples, on) => {
  const out = [];
  let from = -1;
  samples.forEach((s, i) => {
    if (on(s)) { if (from < 0) from = i; }
    else if (from >= 0) { out.push([from, i - 1]); from = -1; }
  });
  if (from >= 0) out.push([from, samples.length - 1]);
  return out;
};

const step = (samples) => {
  const gaps = samples.slice(1).map((s, i) => s.t - samples[i].t).sort((a, b) => a - b);
  return gaps.length ? gaps[Math.floor(gaps.length / 2)] : 16;
};

// A run covers its last frame too: it ends when the next sample shows the state gone, so a 1-frame run is one frame long, not 0 ms.
const span = (samples, [a, b], check, extra) => {
  const endMs = b + 1 < samples.length ? samples[b + 1].t : samples[b].t + step(samples);
  return { check, startMs: samples[a].t, endMs, ms: endMs - samples[a].t, ...extra };
};

const fail = (f, label, fix) => ({ pass: false, measured: f.ms, label, evidence: `${f.startMs}-${f.endMs} ms`, fix, ...f });

/** Skeleton rows that stay on screen longer than `maxMs`: a loading state that lasts is a flash, a stall or a blank the person waits through. */
export function skeletonDwell(samples, { maxMs = 400 } = {}) {
  const out = spans(samples, (s) => s.skel > 0)
    .map((r) => span(samples, r, 'skeletonDwell', { rows: Math.max(...samples.slice(r[0], r[1] + 1).map((s) => s.skel)) }))
    .filter((f) => f.ms > maxMs)
    .map((f) => fail({ ...f, threshold: `<= ${maxMs} ms` }, `${f.rows} skeleton rows for ${f.ms} ms`, 'Show the content, or keep the previous content, until the read lands; do not flash a skeleton over a read this fast.'));
  return out.length ? out : [{ check: 'skeletonDwell', pass: true, measured: 'no skeleton over the limit', threshold: `<= ${maxMs} ms` }];
}

/** Animation that runs without a pause longer than `maxMs`: under reduced motion (`reducedMotion`, limit 100 ms) a loop (a pulse, a spinner) keeps moving the whole time. */
export function motionSpan(samples, { maxMs, reducedMotion = false } = {}) {
  const limit = maxMs ?? (reducedMotion ? 100 : 400);
  const out = spans(samples, (s) => s.anim?.length > 0)
    .map((r) => span(samples, r, 'motionSpan', { animations: [...new Set(samples.slice(r[0], r[1] + 1).flatMap((s) => s.anim))] }))
    .filter((f) => f.ms > limit)
    .map((f) => fail({ ...f, threshold: `<= ${limit} ms` }, `${f.animations.join(', ')} ran ${f.ms} ms`, reducedMotion ? 'Under prefers-reduced-motion, show a static state instead of a looping animation.' : 'End the animation, or keep it under the limit.'));
  return out.length ? out : [{ check: 'motionSpan', pass: true, measured: 'no animation over the limit', threshold: `<= ${limit} ms` }];
}

/** When the page last stopped changing: no skeleton and nothing animating from then on. Fails when it is not settled by the last sample, or settles after `budgetMs`. */
export function settleTime(samples, { budgetMs = 2000 } = {}) {
  let last = -1;
  samples.forEach((s, i) => { if (s.skel > 0 || s.anim?.length > 0) last = i; });
  const never = last === samples.length - 1 && last >= 0;
  const ms = last < 0 ? 0 : (never ? samples[last].t - samples[0].t : samples[last + 1].t - samples[0].t);
  if (never) return [{ check: 'settleTime', pass: false, measured: 'never settled', threshold: `settled within ${budgetMs} ms`, ms, label: `still loading or animating at the last sample (${ms} ms in)`, fix: 'Record until the page is quiet, or fix what keeps it moving.' }];
  if (ms > budgetMs) return [{ check: 'settleTime', pass: false, measured: ms, threshold: `<= ${budgetMs} ms`, ms, label: `settled after ${ms} ms`, fix: 'Cut what the page waits on, or show the content first.' }];
  return [{ check: 'settleTime', pass: true, measured: ms, threshold: `<= ${budgetMs} ms`, ms }];
}

/** A gap between samples longer than `maxMs`: the sampler runs on animation frames, so the page's main thread was blocked (what a person sees as a freeze or a beach ball). */
export function stalls(samples, { maxMs = 250 } = {}) {
  const out = [];
  for (let i = 1; i < samples.length; i++) {
    const ms = samples[i].t - samples[i - 1].t;
    if (ms > maxMs) out.push({ check: 'stalls', pass: false, measured: ms, threshold: `<= ${maxMs} ms`, ms, label: `no frame for ${ms} ms`, evidence: `${samples[i - 1].t}-${samples[i].t} ms`, fix: 'Move the long task off the main thread, or split it.' });
  }
  return out.length ? out : [{ check: 'stalls', pass: true, measured: 'no stall over the limit', threshold: `<= ${maxMs} ms` }];
}

/** All four on one journey's samples, as Findings. `reducedMotion` takes motionSpan's reduced limit. */
export function sampleChecks(samples, opts = {}) {
  return [
    ...skeletonDwell(samples, opts.skeletonDwell),
    ...motionSpan(samples, { reducedMotion: !!opts.reducedMotion, ...opts.motionSpan }),
    ...settleTime(samples, opts.settleTime),
    ...stalls(samples, opts.stalls),
  ];
}

/**
 * Starts an in-page requestAnimationFrame sampler: `{t, skel, anim, text}` once per frame, after paint. `stop()` ends it
 * and returns the samples for sampleChecks. `region` limits the text and skeleton count to one element (default: the body);
 * `skeleton` is the skeleton selector.
 */
// Init scripts pile up on a page, so each page gets one.
const booted = new WeakSet();

export async function startSampler(page, { region = 'body', skeleton = '[class*="keleton"],[data-skeleton]', boot = false } = {}) {
  const install = ([region, skeleton]) => {
    const w = window;
    const run = {};
    w.__frRun = run;
    w.__frSamples = [];
    w.__frStop = false;
    const t0 = performance.now();
    const sample = () => {
      const reg = document.querySelector(region);
      const anim = [];
      for (const a of document.getAnimations()) {
        if (a.playState !== 'running') continue;
        const timing = a.effect?.getTiming();
        anim.push(`${a.transitionProperty ?? a.animationName ?? '?'}:${timing?.duration}${timing?.iterations === Infinity ? ':loop' : ''}`);
      }
      w.__frSamples.push({ t: Math.round(performance.now() - t0), skel: reg ? reg.querySelectorAll(skeleton).length : 0, anim, text: reg ? reg.innerText.trim().length : -1 });
    };
    // rAF fires before paint; a task queued from it runs after the frame has painted.
    const tick = () => {
      if (w.__frStop || w.__frRun !== run) return;
      setTimeout(() => { if (w.__frStop || w.__frRun !== run) return; sample(); requestAnimationFrame(tick); }, 0);
    };
    run.sample = sample;
    requestAnimationFrame(tick);
  };
  // With `boot`, every document the page loads from now on is sampled from its first frame, so a navigation keeps its samples.
  if (boot && !booted.has(page)) { booted.add(page); await page.addInitScript(install, [region, skeleton]); }
  await page.evaluate(install, [region, skeleton]);
  // One last after-paint sample, so the final state is what stop() reports, not the frame before it.
  return {
    stop: () => page.evaluate(async () => {
      const w = window;
      // Wait for the loop's next after-paint sample (or 100 ms, for a hidden tab) so the last state is what's reported.
      const n = w.__frSamples?.length ?? 0;
      const end = performance.now() + 100;
      while ((w.__frSamples?.length ?? 0) === n && performance.now() < end) await new Promise((r) => setTimeout(r, 4));
      // A busy machine can hold a visible page's frames for longer than that: the page as it is now is its last state,
      // not the last frame it drew, from before a change (#1093).
      if (!w.__frStop && (w.__frSamples?.length ?? 0) === n && document.visibilityState === 'visible') w.__frRun?.sample?.();
      w.__frStop = true;
      return w.__frSamples ?? [];
    }).catch(() => []),
  };
}
