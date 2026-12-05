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

const span = (samples, [a, b], check, extra) => ({ check, startMs: samples[a].t, endMs: samples[b].t, ms: samples[b].t - samples[a].t, ...extra });

/** Skeleton rows that stay on screen longer than `maxMs`: a loading state that lasts is a flash, a stall or a blank the person waits through. */
export function skeletonDwell(samples, { maxMs = 400 } = {}) {
  return spans(samples, (s) => s.skel > 0)
    .map((r) => span(samples, r, 'skeletonDwell', { rows: Math.max(...samples.slice(r[0], r[1] + 1).map((s) => s.skel)) }))
    .filter((f) => f.ms > maxMs);
}

/** Animation that runs without a pause longer than `maxMs`: under reduced motion a loop (a pulse, a spinner) keeps moving the whole time. */
export function motionSpan(samples, { maxMs = 400 } = {}) {
  return spans(samples, (s) => s.anim?.length > 0)
    .map((r) => span(samples, r, 'motionSpan', { animations: [...new Set(samples.slice(r[0], r[1] + 1).flatMap((s) => s.anim))] }))
    .filter((f) => f.ms > maxMs);
}

/** When the page last stopped changing: the first time after which no skeleton is shown and nothing animates. Over `budgetMs` fails. */
export function settleTime(samples, { budgetMs = 2000 } = {}) {
  let last = -1;
  samples.forEach((s, i) => { if (s.skel > 0 || s.anim?.length > 0) last = i; });
  const ms = last < 0 ? 0 : (samples[Math.min(last + 1, samples.length - 1)].t - samples[0].t);
  return ms > budgetMs ? [{ check: 'settleTime', ms, budgetMs }] : [];
}

/** A gap between samples longer than `maxMs`: the sampler runs on animation frames, so the page's main thread was blocked (what a person sees as a freeze or a beach ball). */
export function stalls(samples, { maxMs = 250 } = {}) {
  const out = [];
  for (let i = 1; i < samples.length; i++) {
    const gap = samples[i].t - samples[i - 1].t;
    if (gap > maxMs) out.push({ check: 'stall', startMs: samples[i - 1].t, endMs: samples[i].t, ms: gap });
  }
  return out;
}
