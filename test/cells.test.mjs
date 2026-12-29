import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const flows = 'test/fixtures/flows/*.flow.{ts,json}';
const cli = (...args) => spawnSync(process.execPath, ['bin/flow-review.mjs', ...args], { cwd: root, encoding: 'utf8' });

test('cell filters reject every unmatched text before replacing a report', (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-review-cells-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  fs.writeFileSync(path.join(out, 'report.json'), 'previous report');

  for (const [filter, unknown] of [
    ['390-light', '390-light'],
    ['390x844-light,390-light,typo', '390-light, typo'],
    ['', '(empty)'],
    [',', '(empty), (empty)'],
    ['390x844-light, ', '(empty)'],
  ]) {
    const r = cli('run', flows, '--out', out, '--cells', filter);
    assert.equal(r.status, 2, r.stderr);
    assert.ok(r.stderr.includes(`unknown cell ${unknown}`), r.stderr);
    for (const key of ['390x844-light-rm', '1280x800-dark-rm', 'agent']) assert.ok(r.stderr.includes(key), r.stderr);
    assert.equal(fs.readFileSync(path.join(out, 'report.json'), 'utf8'), 'previous report');
  }
});

test('cell filters keep substring and engine matching, including an empty shard', (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-review-cells-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));

  const agent = cli('run', flows, '--out', out, '--cells', 'gen', '--fail-on', 'none');
  assert.equal(agent.status, 0, agent.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8')).summary.units, 1);

  const shard = cli('run', flows, '--out', out, '--engine', 'webkit', '--cells', '390x844-light-rm@webkit', '--shard', '2/2');
  assert.equal(shard.status, 0, shard.stderr);
  assert.match(shard.stderr, /0 of 1 units in shard 2\/2/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8')).summary.units, 0);

  const wrongEngine = cli('run', flows, '--out', out, '--engine', 'chromium', '--cells', '390x844-light-rm@webkit');
  assert.equal(wrongEngine.status, 2, wrongEngine.stderr);
  assert.match(wrongEngine.stderr, /unknown cell 390x844-light-rm@webkit/);
});
