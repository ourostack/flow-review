// checks.sampling samples every frame of each step and judges it: a skeleton that outlives its step's click fails,
// a quick one passes, and a flow that doesn't ask for sampling emits no sampler findings. The fixtures allow a long stall,
// and a skeleton that a slow load or a late timer keeps up: a busy machine freezes the page itself (#576, #1093). The
// slow flow keeps the default skeleton limit, and sample-checks.test.mjs judges each check at its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, '.scratch', 'sampling-wiring');
const SAMPLER = ['skeletonDwell', 'motionSpan', 'settleTime', 'stalls'];

test('checks.sampling judges each step and only when asked', { timeout: 120_000 }, () => {
  fs.rmSync(out, { recursive: true, force: true });
  const r = spawnSync(process.execPath, ['bin/flow-review.mjs', 'run', 'test/fixtures/sampling/flows/*.flow.json', '--out', out, '--fail-on', 'any'], { cwd: root, encoding: 'utf8', env: { ...process.env, FLOW_REVIEW_TEST: '1' } });
  const findings = fs.readFileSync(path.join(out, 'findings.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const of = (flow) => findings.filter((f) => f.flow === `Sampling fixture: ${flow}` && SAMPLER.includes(f.check));

  for (const flow of ['fast', 'slow']) {
    for (const step of ['open', 'load']) assert.deepEqual(of(flow).filter((f) => f.step === step).map((f) => f.check).sort(), [...SAMPLER].sort(), `${flow}/${step}`);
  }
  assert.deepEqual(of('fast').filter((f) => !f.pass), []);
  // A goto step is sampled from the page's first frame: its boot skeleton is seen, not lost to the navigation.
  const boot = of('boot').filter((f) => !f.pass);
  // The goto returns at load, with the boot skeleton still up: only samples taken from the first frame can say so.
  assert.deepEqual(boot.map((f) => [f.step, f.check, f.measured]), [['open', 'settleTime', 'never settled']]);
  const bad = of('slow').filter((f) => !f.pass);
  assert.deepEqual(bad.map((f) => [f.step, f.check]), [['load', 'skeletonDwell']]);
  assert.ok(bad[0].measured > 400, `measured ${bad[0].measured}`);
  assert.equal(r.status, 1, r.stderr);
});

test('a flow without checks.sampling emits no sampler findings', { timeout: 120_000 }, () => {
  const dir = path.join(root, '.scratch', 'sampling-off');
  fs.rmSync(dir, { recursive: true, force: true });
  const flow = JSON.parse(fs.readFileSync(path.join(root, 'test/fixtures/sampling/flows/slow.flow.json'), 'utf8'));
  delete flow.checks.sampling;
  flow.checks.only = ['step'];
  const file = path.join(root, '.scratch', 'sampling-off.flow.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(flow));
  spawnSync(process.execPath, ['bin/flow-review.mjs', 'run', file, '--out', dir], { cwd: root, encoding: 'utf8' });
  const findings = fs.readFileSync(path.join(dir, 'findings.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(findings.filter((f) => SAMPLER.includes(f.check)), []);
});
