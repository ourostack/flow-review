// The calibration's arithmetic (paired factors, corrections) and the duty cycle's hold, without loading the computer:
// the factors are made-up timings, and the duty cycle stops and continues an idle child.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { pairedFactor, roundsFactor, nextCorrection, bracketCorrection, converge, within, medianError, enoughPairs, enoughRounds } from '../lib/constrain-calibrate.mjs';

test('a paired factor is the median of each pair, so a slow moment slows both halves and cancels', () => {
  // The runner ran at half speed for the second pair: a single baseline (100 ms) would read 8× there.
  const m = pairedFactor([100, 200, 100], [400, 800, 410]);
  assert.deepEqual(m.factors, [4, 4, 4.1]);
  assert.equal(m.achieved, 4);
  assert.equal(m.baselineMs, 100);
  assert.equal(m.constrainedMs, 410);
});

test('a pair without a timing is left out, and none left gives no factor', () => {
  assert.deepEqual(pairedFactor([100, 0, NaN], [400, 300, 500]).factors, [4]);
  assert.equal(pairedFactor([0], [400]).achieved, null);
});

test("short tasks count against their own round, so a computer that changes speed between rounds doesn't move the factor (#217)", () => {
  // As a macOS runner ran them: it got a third faster during the third round. One median of each side read 14.7 ms -> 42.6 ms,
  // 2.9×, and the run was refused; the constraint was right, and measured 3.85× on long work.
  const m = roundsFactor([
    { base: [14.9, 14.8, 14.8], constrained: [36.1, 55.7, 55.5, 48.0] },
    { base: [14.6, 13.8, 14.7], constrained: [51.2, 44.8, 57.3, 54.1] },
    { base: [14.7, 18.1, 10.9], constrained: [41.4, 42.6, 33.9, 35.9] },
    { base: [10.9, 10.9, 10.9], constrained: [36.2, 36.9, 33.1, 41.7] },
  ]);
  assert.ok(m.constrainedMs / m.baselineMs < 3, 'one median of each side is outside ±25%');
  assert.ok(within(m.achieved, 4, 0.25), `${m.achieved}×`);
  // The same tasks on a computer whose speed never changes, and with the change in the other direction.
  const at = (speeds, factor) => roundsFactor(speeds.map((k) => ({ base: [10 * k, 10 * k, 10 * k], constrained: [36, 40, 40, 44].map((ms) => (ms * k * factor) / 4) })));
  for (const speeds of [[1, 1, 1, 1], [1.4, 1.4, 1, 1], [1, 1, 1.4, 1.4], [1, 1.4, 1, 1.4]]) assert.equal(at(speeds, 4).achieved, 4, speeds.join());
  // A constraint that lets short tasks through still reads as it is.
  assert.equal(at([1.4, 1.4, 1, 1], 1.2).achieved, 1.2);
});

test('short tasks take four rounds, more while the rounds scatter, and at most twenty', () => {
  assert.equal(enoughRounds([4, 4.02, 3.98]), false, 'never fewer than four');
  assert.equal(enoughRounds([4, 4.02, 3.98, 4.1]), true, 'four that agree are enough');
  const wild = Array.from({ length: 20 }, (_, i) => [2.6, 5.6, 4, 3.1][i % 4]);
  for (const n of [4, 10, 19]) assert.equal(enoughRounds(wild.slice(0, n)), false, `${n} that scatter are not`);
  assert.equal(enoughRounds(wild), true, 'twenty is the most');
  // Tasks that agree within each round, in rounds that don't: one factor a round shows the scatter.
  const { factors } = roundsFactor([8, 10, 12, 14].map((ms) => ({ base: [ms, ms, ms], constrained: [40, 40, 40, 40] })));
  assert.deepEqual(factors, [5, 4, 3.33, 2.86]);
  assert.equal(enoughRounds(factors), false);
});

test('a correction is the plain ratio first, bounded to 2× either way', () => {
  assert.equal(nextCorrection(4, [{ strength: 1, achieved: 5 }]), 0.8);
  assert.equal(nextCorrection(4, [{ strength: 1, achieved: 16 }]), 0.5, 'one wild reading moves the ratio at most 2×');
  assert.equal(nextCorrection(4, [{ strength: 1, achieved: 1 }]), 2);
});

test('a correction learns how far the factor moved for the last change, and corrects by that', () => {
  // The ratio went down 0.8×; the factor went from 5 to 3.2, (0.64 = 0.8^2): elasticity 2, so the next step is the
  // square root of the plain ratio.
  const next = nextCorrection(4, [{ strength: 1, achieved: 5 }, { strength: 0.8, achieved: 3.2 }]);
  assert.ok(Math.abs(next - Math.sqrt(4 / 3.2)) < 1e-9, `${next}`);
  // A factor that moved the wrong way counts as elasticity 1: the plain ratio.
  assert.equal(nextCorrection(4, [{ strength: 1, achieved: 5 }, { strength: 0.8, achieved: 5 }]), 0.8);
});

test('a factor that barely moved for a change is noise, and never makes a correction larger than the plain ratio', () => {
  // 5 → 4.8 for a 0.8× change is an elasticity of 0.18: taken at its word, the next step would be (4 / 4.8)^(1 / 0.18).
  assert.equal(nextCorrection(4, [{ strength: 1, achieved: 5 }, { strength: 0.8, achieved: 4.8 }]), 4 / 4.8);
});

test('from three measurements a correction follows the line through all of them, not the last scatter', () => {
  // A duty cycle's factors on a shared macOS runner: ratios within 10% of each other read 3.14 to 4.67.
  const readings = [[1, 5.5], [0.7275, 3.14], [0.835, 4.6], [0.795, 3.65], [0.82, 3.66], [0.895, 4.52], [0.85, 4.67]];
  const history = readings.map(([strength, achieved]) => ({ strength, achieved }));
  const last = history.at(-1);
  assert.ok(nextCorrection(4, history.slice(0, 2)) > 1, 'two readings take the last at its word');
  const k = nextCorrection(4, history);
  assert.ok(k > 0.95 && k < 1.02, `${k}: the line puts 4× at about the strength it was at, where the last reading (${last.achieved}×) asked for ${(4 / last.achieved).toFixed(2)}`);
});

test("a median's error grows with the pairs' scatter and shrinks with their number", () => {
  assert.equal(medianError([4]), Infinity);
  assert.equal(medianError([4, 4, 4]), 0);
  const tight = medianError([3.9, 4, 4.1]);
  const loose = medianError([3, 4, 5]);
  assert.ok(Math.abs(tight - (1.2533 * 1.4826 * 0.1) / Math.sqrt(3) / 4) < 1e-12, `${tight}`);
  assert.ok(loose > tight * 9.9 && loose < tight * 10.1, `${loose} against ${tight}`);
  assert.ok(medianError([3, 4, 5, 3, 4, 5, 3, 4, 5]) < loose, 'more pairs, a more precise median');
});

test('a measurement takes three pairs, more while they scatter, and at most fifteen', () => {
  const precision = 0.025;
  assert.equal(enoughPairs([4, 4.02], { precision }), false, 'never fewer than three');
  assert.equal(enoughPairs([4, 4.02, 3.98], { precision }), true, 'three that agree are enough');
  assert.equal(enoughPairs([3, 4, 5.5], { precision }), false, 'three that scatter are not');
  assert.equal(enoughPairs([3, 4, 4.05], { precision }), false, 'nor three of which two agree and one is far off');
  const wild = [3, 4, 5.5, 3.1, 6, 2.8, 4.4, 5, 3.3, 5.8, 2.9, 4.1, 5.2, 3.4, 4.6];
  assert.equal(enoughPairs(wild.slice(0, 14), { precision }), false, 'nor fourteen that scatter as much');
  assert.equal(enoughPairs(wild, { precision }), true, 'fifteen is the most');
});

test("a page whose slowdown dips as the rate rises is brought to its factor, where following the slope runs out of corrections short of it (#1126)", async () => {
  // The middle readings of a page at each DevTools rate on GitHub's quiet macOS runners, joined up.
  const curve = [[4, 3.51], [4.5, 3.73], [5, 3.41], [5.5, 4.08], [6, 4.68], [7, 5.11], [8, 6.64], [16, 12.42]];
  const at = (rate) => { const i = Math.max(1, curve.findIndex(([r]) => r >= rate)); const [[r0, f0], [r1, f1]] = [curve[i - 1], curve[i]]; return f0 + ((f1 - f0) * (rate - r0)) / (r1 - r0); };
  const settle = async (next, first) => {
    let rate = 4;
    let n = 0;
    const m = await converge({ target: 4, tolerance: 0.1, aim: 0.05, maxCorrections: first ? 6 : 4, next, measure: async () => ({ achieved: n++ === 0 && first ? first : at(rate) }), correct: async (k) => { rate *= k; return { strength: k }; } });
    return { ...m, rate };
  };
  const m = await settle(bracketCorrection);
  assert.ok(within(m.achieved, 4, 0.05), `${m.achieved}× at rate ${m.rate}`);
  assert.ok(m.rate > 5.3 && m.rate < 5.7, `rate ${m.rate}`);
  // A false first reading doesn't hold every later step just under it.
  const misled = await settle(bracketCorrection, 4.5);
  assert.ok(misled.rate > 4.2, `rate ${misled.rate} after a false 4.5× at 4`);
  const slope = await settle(nextCorrection);
  assert.ok(!within(slope.achieved, 4, 0.05), `following the slope: ${slope.achieved}× at rate ${slope.rate}`);
});

test('between two readings either side of the target the correction goes between them, and otherwise at least 10%', () => {
  const next = bracketCorrection(4, [{ strength: 1, achieved: 3.5 }, { strength: 1.4, achieved: 4.6 }]);
  assert.ok(1.4 * next > 1 && 1.4 * next < 1.4, `${1.4 * next}`);
  assert.equal(bracketCorrection(4, [{ strength: 1, achieved: 3.8 }]), 4 / 3.8, 'the plain ratio first');
  assert.equal(bracketCorrection(4, [{ strength: 1, achieved: 3.5 }, { strength: 1.1, achieved: 3.8 }]), 1.1);
  assert.equal(bracketCorrection(4, [{ strength: 1, achieved: 4.6 }, { strength: 0.9, achieved: 4.2 }]), 1 / 1.1);
  assert.equal(bracketCorrection(4, [{ strength: 1, achieved: 1 }]), 2, 'at most 2×');
  // The crossing between neighbours counts, whatever a stronger setting read since.
  const near = 1.5 * bracketCorrection(4, [{ strength: 1.09, achieved: 3.7 }, { strength: 1.2, achieved: 4.3 }, { strength: 1.5, achieved: 3.8 }]);
  assert.ok(near > 1.09 && near < 1.2, `${near}`);
  // A stronger setting that read lower is no bracket: it goes on up.
  assert.ok(bracketCorrection(4, [{ strength: 1, achieved: 4.3 }, { strength: 1.2, achieved: 3.5 }]) >= 1.1);
});

test('4× ±10% is 3.6× to 4.4×, both ends included', () => {
  assert.equal(within(3.6, 4, 0.1), true);
  assert.equal(within(4.4, 4, 0.1), true);
  assert.equal(within(3.59, 4, 0.1), false);
  assert.equal(within(4.41, 4, 0.1), false);
});

// A made-up duty cycle on a computer that resumes a process 1 ms late: each 10 ms cycle's run loses that 1 ms, so a
// ratio of 4 measures 6.67×, as GitHub's busy macOS runners did. `strength` scales the ratio.
const lateResume = (lossMs = 1, periodMs = 10) => {
  let ratio = 4;
  return {
    measure: async () => ({ achieved: Math.round((periodMs / (periodMs / ratio - lossMs)) * 100) / 100, factors: [] }),
    correct: async (k) => { const before = ratio; ratio = Math.min(12, Math.max(2, ratio * k)); return { strength: ratio / before, reset: false }; },
    ratio: () => ratio,
  };
};

test('the calibration corrects a constraint that slows far more than its setting says until it is on target', async () => {
  const c = lateResume();
  const m = await converge({ target: 4, tolerance: 0.1, ...c });
  assert.equal(m.calibration[0].achieved, 6.67, 'it started at 6.67×');
  assert.equal(m.within, true);
  assert.ok(within(m.achieved, 4, 0.05), `ended within ±5%: ${m.achieved}× after ${m.corrections} corrections`);
  assert.ok(m.corrections <= 6);
  assert.equal(m.calibration.length, m.corrections + 1);
  assert.equal(m.calibration.at(-1).achieved, m.achieved);
});

test('a constraint that stays on target is measured once and not corrected', async () => {
  let corrected = 0;
  const m = await converge({ target: 4, tolerance: 0.1, measure: async () => ({ achieved: 4.08, factors: [4.1, 4.08, 4.0] }), correct: async () => { corrected++; return { strength: 1, reset: false }; } });
  assert.deepEqual([m.corrections, corrected, m.within, m.achieved], [0, 0, true, 4.08]);
});

test("a constraint that can't reach the target says so after six corrections, so the run is refused", async () => {
  // Whatever the correction, the computer gives 8×: a mechanism stuck at its bound, or a host that starves the tree.
  const calls = [];
  const m = await converge({ target: 4, tolerance: 0.1, measure: async () => ({ achieved: 8, factors: [8, 8, 8] }), correct: async (k) => { calls.push(k); return { strength: k, reset: false }; } });
  assert.equal(m.within, false);
  assert.equal(m.corrections, 6);
  assert.equal(m.calibration.length, 7);
  assert.ok(calls.every((k) => k >= 0.5 && k <= 2), `every correction bounded to 2× either way: ${calls}`);
});

test('a reset (the duty cycle\'s period doubled) starts the learning again', async () => {
  const seen = [];
  let n = 0;
  const readings = [9, 6, 4.02];
  await converge({ target: 4, tolerance: 0.1, measure: async () => ({ achieved: readings[n++], factors: [] }), correct: async (k) => { seen.push(k); return { strength: 1, reset: true }; } });
  // After a reset the history holds one measurement, so the next correction is the plain ratio again.
  assert.deepEqual(seen.map((k) => Math.round(k * 1000) / 1000), [0.5, Math.round((4 / 6) * 1000) / 1000]);
});

const duty = fileURLToPath(new URL('../lib/constrain-duty.mjs', import.meta.url));

async function virtualDuty(steps) {
  const shared = new SharedArrayBuffer(4 * 1027);
  const s = new Int32Array(shared);
  s[1] = 123;
  const ratio = new Float64Array(new SharedArrayBuffer(24));
  ratio[0] = steps[0].ratio;
  ratio[1] = steps[0].period;
  const runs = steps.map(() => []);
  let now = 0, on = 0, phase = 0;
  const source = readFileSync(duty, 'utf8').replace(/^import .*;\n/gm, '');
  await runInNewContext(`(async () => { ${source} })()`, {
    workerData: { shared, ratio: ratio.buffer }, parentPort: { postMessage() {} },
    performance: { now: () => now },
    setTimeout: (fn, ms) => {
      now += Math.max(1, Math.floor(ms));
      if (ratio[0] <= 1 && ratio[2] === 1) ratio[0] = steps[phase].ratio;
      fn();
    },
    process: { kill: (_pid, signal) => {
      if (phase === steps.length) return;
      if (signal === 'SIGSTOP') runs[phase].push(now - on);
      else {
        if (runs[phase].length === 250) {
          if (++phase === steps.length) Atomics.store(s, 0, 1);
          else {
            ratio[0] = steps[phase].hold ? 1 : steps[phase].ratio;
            ratio[1] = steps[phase].period;
          }
        }
        on = now;
      }
    } },
    SharedArrayBuffer, Int32Array, Float64Array, Atomics, Promise,
  });
  return runs.map((r) => r.reduce((a, b) => a + b, 0) / r.length);
}

test('whole-millisecond timers retain fractional run slices, including after a retune or hold', async () => {
  const cases = [
    [{ ratio: 4, period: 10 }],
    [{ ratio: 3.36, period: 10 }, { ratio: 3.44, period: 10 }],
    [{ ratio: 4, period: 10 }, { ratio: 4, period: 12, hold: true }],
  ];
  for (const steps of cases) {
    const means = await virtualDuty(steps);
    for (let i = 0; i < steps.length; i++) {
      const expected = steps[i].period / steps[i].ratio;
      assert.ok(Math.abs(means[i] - expected) < 0.01, `phase ${i}: ${means[i]} ms per run, expected ${expected}`);
    }
  }
});

const stateOf = (pid) => spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
// Whether `fn` held at any check within `ms`: the state a stopped-and-continued process is in changes between checks.
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  do { if (fn()) return true; await new Promise((r) => setTimeout(r, 2)); } while (Date.now() < end);
  return false;
};

test('the duty cycle holds with the tree running, says so, and cycles again after', { skip: process.platform === 'win32' && 'POSIX signals' }, async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });
  const shared = new SharedArrayBuffer(4 * 1027);
  const s = new Int32Array(shared);
  s[1] = child.pid;
  const ratio = new Float64Array(new SharedArrayBuffer(24));
  ratio[0] = 4;
  ratio[1] = 10;
  const worker = new Worker(duty, { workerData: { shared, ratio: ratio.buffer }, execArgv: [] });
  const done = new Promise((resolve) => worker.once('message', resolve));
  try {
    assert.ok(await until(() => stateOf(child.pid).startsWith('T')), 'the cycle stops the tree');
    ratio[0] = 1;
    assert.ok(await until(() => ratio[2] === 1), 'the hold is answered');
    for (let i = 0; i < 20; i++) {
      assert.ok(!stateOf(child.pid).startsWith('T'), 'and the tree runs while it lasts');
      await new Promise((r) => setTimeout(r, 5));
    }
    ratio[0] = 4;
    assert.ok(await until(() => ratio[2] === 0), 'the end of the hold is answered');
    assert.ok(await until(() => stateOf(child.pid).startsWith('T')), 'and the cycle stops the tree again');
  } finally {
    Atomics.store(s, 0, 1);
    await done;
    await worker.terminate();
    child.kill('SIGKILL');
  }
  assert.ok(!stateOf(child.pid).startsWith('T'));
});

test("an older caller's 16-byte buffer (ratio and period only) keeps cycling", { skip: process.platform === 'win32' && 'POSIX signals' }, async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });
  const shared = new SharedArrayBuffer(4 * 1027);
  const s = new Int32Array(shared);
  s[1] = child.pid;
  const ratio = new Float64Array(new SharedArrayBuffer(16));
  ratio[0] = 4;
  ratio[1] = 10;
  const worker = new Worker(duty, { workerData: { shared, ratio: ratio.buffer }, execArgv: [] });
  const done = new Promise((resolve) => worker.once('message', resolve));
  try {
    // A whole cycle is a stop, a continue and the next stop. The first stop alone isn't one: a busy machine can hold the
    // worker's thread between stopping the tree and checking the stop flag, so the flag set here ends it with no cycle.
    assert.ok(await until(() => stateOf(child.pid).startsWith('T')), 'the cycle stops the tree');
    assert.ok(await until(() => !stateOf(child.pid).startsWith('T')), 'continues it');
    assert.ok(await until(() => stateOf(child.pid).startsWith('T')), 'and stops it again');
  } finally {
    Atomics.store(s, 0, 1);
    const account = await done;
    await worker.terminate();
    child.kill('SIGKILL');
    assert.ok(account.cycles > 0, JSON.stringify(account));
    assert.equal(account.ratio, 4);
  }
});
