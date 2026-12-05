import assert from 'node:assert/strict';
import test from 'node:test';
import { skeletonDwell, motionSpan, settleTime, stalls } from '../lib/sample-checks.mjs';

const at = (t, skel = 0, anim = []) => ({ t, skel, anim, text: 10, r: {} });
const run = (from, to, step, make) => { const a = []; for (let t = from; t <= to; t += step) a.push(make(t)); return a; };

test('skeletonDwell: a skeleton shown 850 ms fails, one shown 80 ms passes', () => {
  const slow = [...run(0, 400, 16, (t) => at(t)), ...run(416, 1266, 16, (t) => at(t, 6)), ...run(1282, 1400, 16, (t) => at(t))];
  const [f] = skeletonDwell(slow);
  assert.ok(f.ms > 800 && f.rows === 6);
  const quick = [...run(0, 100, 16, (t) => at(t)), ...run(112, 192, 16, (t) => at(t, 3)), ...run(208, 400, 16, (t) => at(t))];
  assert.deepEqual(skeletonDwell(quick), []);
});

test('motionSpan: a loop that never pauses fails, a 200 ms fade passes', () => {
  const loop = run(0, 3000, 16, (t) => at(t, 0, ['opacity:1600']));
  assert.equal(motionSpan(loop)[0].animations[0], 'opacity:1600');
  const fade = [...run(0, 200, 16, (t) => at(t, 0, ['opacity:150'])), ...run(216, 1000, 16, (t) => at(t))];
  assert.deepEqual(motionSpan(fade), []);
});

test('settleTime: still loading past the budget fails', () => {
  assert.equal(settleTime(run(0, 4000, 16, (t) => at(t, t < 3500 ? 4 : 0)))[0].ms > 3000, true);
  assert.deepEqual(settleTime(run(0, 4000, 16, (t) => at(t, t < 500 ? 4 : 0))), []);
});

test('stalls: a 600 ms gap between samples is a frozen main thread', () => {
  const s = [at(0), at(16), at(32), at(632), at(648)];
  assert.deepEqual(stalls(s).map((f) => f.ms), [600]);
  assert.deepEqual(stalls(run(0, 500, 16, (t) => at(t))), []);
});
