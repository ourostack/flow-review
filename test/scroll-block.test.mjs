// scroll: { target, block } puts a box taller than the view at its start or its end, so each part of it can be framed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('scroll block aligns a tall box to its start and to its end', { timeout: 120_000 }, () => {
  const out = path.join(root, '.scratch', 'scroll-block');
  fs.rmSync(out, { recursive: true, force: true });
  const r = spawnSync(process.execPath, ['bin/flow-review.mjs', 'run', 'test/fixtures/scroll-block/flows/block.flow.json', '--out', out, '--fail-on', 'any'], { cwd: root, encoding: 'utf8', env: { ...process.env, FLOW_REVIEW_TEST: '1' } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const findings = fs.readFileSync(path.join(out, 'findings.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(findings.filter((f) => f.check === 'step').map((f) => [f.step, f.pass]), [['open', true], ['top', true], ['bottom', true]]);
});
