// The calibration loop: a fixed amount of CPU-bound work, timed. The same work before and after a constraint gives the
// slowdown it achieved, so a run proves its "4×" instead of assuming it.

/** A fixed amount of integer work that the JIT can't skip. */
export function spin(iterations) {
  let x = 1;
  for (let i = 0; i < iterations; i++) x = (Math.imul(x, 1103515245) + 12345 + i) | 0;
  return x;
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
// The mean of the two middle values for an even count, where `median` takes the higher.
const middle = (xs) => { const s = [...xs].sort((a, b) => a - b); return (s[Math.floor((s.length - 1) / 2)] + s[Math.floor(s.length / 2)]) / 2; };

/** Milliseconds `spin(iterations)` takes, the median of `samples` runs. */
export function timeSpin(iterations, samples = 3) {
  const ms = [];
  for (let k = 0; k < samples; k++) {
    const t = performance.now();
    spin(iterations);
    ms.push(performance.now() - t);
  }
  return median(ms);
}

/** Runs the loop enough for the JIT to settle on its fastest code, so later timings compare like with like. */
export function warmUp() {
  for (let i = 0; i < 200; i++) spin(1 << 14);
}

/** Warms the loop up and sizes it to take about `targetMs` here, now; returns `{ iterations, ms }` (the baseline). */
export function baseline(targetMs = 150, samples = 3) {
  warmUp();
  let n = 1 << 16;
  while (timeSpin(n, 1) < targetMs / 8 && n < 2 ** 34) n *= 2;
  n = Math.max(1, Math.round((n * targetMs) / timeSpin(n, 3)));
  return { iterations: n, ms: timeSpin(n, samples) };
}

/** The slowdown factor of `ms` against a baseline of `baseMs`, to two decimals. */
export const factorOf = (ms, baseMs) => Math.round((ms / baseMs) * 100) / 100;

/** Whether an achieved factor is within `tolerance` (a fraction, 0.25 for ±25%) of the target. */
// The bound allows for floating point, so a factor measured at exactly 4.4 is within 4× ±10%.
export const within = (achieved, target, tolerance) => Math.abs(achieved - target) <= target * tolerance + 1e-9;

/**
 * The slowdown of adjacent pairs: each constrained time over the unconstrained one timed just before it, on the same
 * computer a moment apart, so a computer that changes speed between them (a virtual machine whose host gets busier, a
 * core that changes clock) moves both. Returns the median of the pairs' factors (`achieved`), each pair's (`factors`),
 * and the median times. Pairs with a time that isn't a positive number are left out; none left gives `achieved: null`.
 */
export function pairedFactor(baseMs, constrainedMs) {
  const pairs = baseMs.map((b, k) => [b, constrainedMs[k]]).filter(([b, c]) => b > 0 && c > 0 && Number.isFinite(b) && Number.isFinite(c));
  if (!pairs.length) return { achieved: null, factors: [], baselineMs: null, constrainedMs: null };
  const factors = pairs.map(([b, c]) => factorOf(c, b));
  return { achieved: median(factors), factors, baselineMs: median(pairs.map((p) => p[0])), constrainedMs: median(pairs.map((p) => p[1])) };
}

/**
 * The slowdown of short tasks timed in rounds, `{ base, constrained }` each: some with the constraint lifted, then some
 * under it a moment later. Each constrained task counts against the median of its own round's unconstrained ones, and
 * the factor (`achieved`) is the median of all of those. One median of every round's unconstrained tasks against one of
 * every constrained task goes wrong when the computer changes speed between rounds: each can land on a different side of
 * the change, and a macOS runner that got a third faster part way read 2.9× where the tasks of each round against their
 * own read 3.32× (#217). `factors` has each round's own factor, the middle of its tasks'.
 */
export function roundsFactor(rounds) {
  const perRound = rounds.map(({ base, constrained }) => constrained.map((ms) => ms / median(base)));
  return { achieved: Math.round(median(perRound.flat()) * 100) / 100, factors: perRound.map((f) => Math.round(middle(f) * 100) / 100), baselineMs: median(rounds.flatMap((r) => r.base)), constrainedMs: median(rounds.flatMap((r) => r.constrained)) };
}

/**
 * Whether a measurement of short tasks has enough rounds: at least four, and then until the error of their median
 * (medianError, about one standard error) is within 4%, or there are twenty. `factors` is one factor a round
 * (roundsFactor): the tasks of a round share its unconstrained times, so counting each task would take them for more
 * evidence than they are and stop too early. Four are enough on a quiet computer; on a busy macOS runner four alone read
 * outside ±25% about one time in seven with the constraint right (#217).
 */
export const enoughRounds = (factors) => enoughPairs(factors, { precision: 0.04, min: 4, max: 20 });

/**
 * How precisely the median of `factors` is known, as a fraction of it: its standard error, ×1.2533 for a median of the
 * pairs' scatter over √n. The scatter is the larger of the sample standard deviation and the median absolute deviation
 * (×1.4826, the standard deviation of normal noise): with few pairs the median absolute deviation is only the smaller
 * gap to the median (3, 4 and 4.05 would read as tight), and with more it keeps one wild pair from counting for too
 * much. Infinity with fewer than two. A busy computer's pairs scatter, and need more of them for the same precision.
 */
export function medianError(factors) {
  const n = factors.length;
  if (n < 2) return Infinity;
  const m = median(factors);
  const mad = 1.4826 * median(factors.map((f) => Math.abs(f - m)));
  const mean = factors.reduce((a, f) => a + f, 0) / n;
  const sd = Math.sqrt(factors.reduce((a, f) => a + (f - mean) ** 2, 0) / (n - 1));
  return (1.2533 * Math.max(mad, sd)) / Math.sqrt(n) / m;
}

/**
 * Whether a measurement has enough pairs: at least `min`, and then until the median's error (medianError) is within
 * `precision` (a fraction) or there are `max`.
 */
export const enoughPairs = (factors, { precision, min = 3, max = 15 }) => factors.length >= max || (factors.length >= min && medianError(factors) <= precision);

/**
 * The next correction to a constraint that measured `history.at(-1).achieved` against a `target` factor: how many times
 * stronger (over 1) or weaker (under 1) to make it. `history` is each measurement so far with the constraint's strength
 * when it was taken (`{ strength, achieved }`, strength relative to where it started). One measurement gives the plain
 * ratio, target over achieved. From two at different strengths it learns how far the factor moves for a change in
 * strength (its elasticity, from 1 to 3; a factor that moved the wrong way, or not at all, counts as 1) and corrects
 * by that: a duty cycle on a computer that resumes a process late slows more than its ratio says, and more so the shorter
 * its runs, so its factor moves further than its ratio. An elasticity under 1 is taken as 1: on a busy computer it is
 * mostly two noisy readings, and it would make the next correction larger than the plain ratio, chasing the noise. From
 * three measurements on, the elasticity and the factor at the current strength both come from a line fitted to all of them.
 * One correction is at most 2× either way.
 */
export function nextCorrection(target, history) {
  const last = history.at(-1);
  if (history.length >= 3) return fittedCorrection(target, history);
  const ratio = target / last.achieved;
  let elasticity = 1;
  const prev = history.at(-2);
  if (prev && prev.strength !== last.strength) {
    const e = Math.log(last.achieved / prev.achieved) / Math.log(last.strength / prev.strength);
    if (Number.isFinite(e) && e > 0) elasticity = Math.min(3, Math.max(1, e));
  }
  return Math.min(2, Math.max(0.5, ratio ** (1 / elasticity)));
}

// From three measurements on, the elasticity is the slope of a least-squares line through all of them (log factor over log
// strength), and the factor at the current strength is that line's, not the last reading's: on a shared runner one
// measurement scatters by ±15%, and a constraint steered by its last two readings chases that scatter (a duty cycle on a
// macOS runner went 3.14, 4.6, 3.65, 3.66, 4.52, 4.67 for ratios within 10% of each other) while the line settles.
function fittedCorrection(target, history) {
  const xs = history.map((h) => Math.log(h.strength));
  const ys = history.map((h) => Math.log(h.achieved));
  const mean = (v) => v.reduce((a, b) => a + b, 0) / v.length;
  const mx = mean(xs);
  const my = mean(ys);
  const sxx = xs.reduce((a, x) => a + (x - mx) ** 2, 0);
  const slope = sxx > 0 ? xs.reduce((a, x, i) => a + (x - mx) * (ys[i] - my), 0) / sxx : 1;
  const elasticity = Number.isFinite(slope) ? Math.min(3, Math.max(1, slope)) : 1;
  const level = mean(ys.map((y, i) => y - elasticity * xs[i]));
  const atLast = Math.exp(level + elasticity * xs.at(-1));
  return Math.min(2, Math.max(0.5, (target / atLast) ** (1 / elasticity)));
}

/**
 * The next correction for a constraint whose factor doesn't rise smoothly with its strength, as `nextCorrection` takes it
 * to: on GitHub's macOS runners a page slowed 3.5× at DevTools' rate 4, 3.7× at 4.5, only 3.4× at 5 and 4.1× at 5.5, and
 * a correction that follows the slope took ever smaller steps and ran out of them at about 5 (#1126). Where
 * neighbouring readings go from under the target to over it, it goes between them; otherwise it goes the plain ratio, and
 * at least 10% after the first, so it gets past a dip. Same arguments and same 2× bound as `nextCorrection`.
 */
export function bracketCorrection(target, history) {
  const last = history.at(-1);
  // Where the readings, in order of strength, go from under the target to over it, nearest the last one. A crossing within
  // 1.5% is left out: a step inside it only measures the same place again, and one false reading would hold the rest there.
  const byStrength = [...history].sort((a, b) => a.strength - b.strength);
  const away = ([low, high]) => Math.abs(Math.log((low.strength * high.strength) / last.strength ** 2));
  const [crossing] = byStrength.slice(1).map((high, i) => [byStrength[i], high])
    .filter(([low, high]) => low.achieved < target && high.achieved > target && high.strength / low.strength > 1.015)
    .sort((a, b) => away(a) - away(b));
  let k = target / last.achieved;
  if (crossing) {
    const [low, high] = crossing;
    // Not beside either reading, which would only measure it again.
    const share = Math.min(0.9, Math.max(0.1, Math.log(target / low.achieved) / Math.log(high.achieved / low.achieved)));
    k = (low.strength * (high.strength / low.strength) ** share) / last.strength;
  } else if (history.length > 1) k = k > 1 ? Math.max(k, 1.1) : Math.min(k, 1 / 1.1);
  return Math.min(2, Math.max(0.5, k));
}

/**
 * The calibration loop: `measure()` (resolving `{ achieved, factors, ... }`), and while the factor is more than `aim`
 * (a fraction) from `target`, `correct(k)` (resolving `{ strength, reset }`; `next` picks `k`, see nextCorrection) and measure again, at
 * most `maxCorrections` times. `step(m)` adds what a measurement's entry in `calibration` should say besides its factors
 * (the mechanism's setting then). Resolves the last measurement with `corrections`, `calibration` (every measurement in
 * order) and `within`, whether that last one is within `tolerance`: a constraint that never got there says so. The
 * process tree then refuses to run; a page is left throttled, and its result says it missed.
 */
export async function converge({ target, tolerance, aim = Math.min(0.05, tolerance / 2), maxCorrections = 6, next = nextCorrection, measure, correct, step = () => ({}) }) {
  let m = await measure();
  let strength = 1;
  const history = [{ strength, achieved: m.achieved }];
  const calibration = [{ achieved: m.achieved, factors: m.factors, ...step(m) }];
  let corrections = 0;
  while (corrections < maxCorrections && !within(m.achieved, target, aim)) {
    const applied = await correct(next(target, history));
    corrections++;
    // A constraint that started again from the profile (a duty cycle whose period doubled): what was learned no longer
    // applies.
    if (applied.reset) { history.length = 0; strength = 1; } else strength *= applied.strength;
    m = await measure();
    history.push({ strength, achieved: m.achieved });
    calibration.push({ achieved: m.achieved, factors: m.factors, ...step(m) });
  }
  return { ...m, corrections, calibration, within: within(m.achieved, target, tolerance) };
}
