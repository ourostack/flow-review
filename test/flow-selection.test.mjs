import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = (...args) => spawnSync(process.execPath, ['bin/flow-review.mjs', ...args], { cwd: root, encoding: 'utf8' });
const valid = 'test/fixtures/flows/agent.flow.json';
const missing = 'test/fixtures/flows/missing.flow.json';

test('every flow pattern must match a flow, including in merge coverage', (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-selection-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  fs.writeFileSync(path.join(out, 'report.json'), 'previous report');
  for (const args of [
    ['run', valid, missing, '--out', out],
    ['list', valid, missing],
    ['validate', valid, missing],
    ['merge', '--out', out, '--flows', valid, '--flows', missing],
  ]) {
    const r = cli(...args);
    assert.equal(r.status, 2, r.stderr);
    assert.ok(r.stderr.includes(missing), r.stderr);
    assert.match(r.stderr, /no flow files match/);
    assert.equal(fs.readFileSync(path.join(out, 'report.json'), 'utf8'), 'previous report');
  }
  const empty = cli('validate', valid, '');
  assert.equal(empty.status, 2, empty.stderr);
  assert.match(empty.stderr, /no flow files match \(empty\)/);
  const notFlow = cli('validate', valid, 'package.json');
  assert.equal(notFlow.status, 2, notFlow.stderr);
  assert.match(notFlow.stderr, /package\.json/);
});

test('valid patterns, brace alternatives, and default discovery still work', (t) => {
  const r = cli('validate', valid);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /agent\.flow\.json/);

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-default-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, 'flows'));
  const bin = path.join(root, 'bin/flow-review.mjs');
  const action = fs.readFileSync(path.join(root, 'action.yml'), 'utf8');
  const pattern = /^  flows:\n(?:.*\n)*?    default: (.+)$/m.exec(action)[1];
  const formats = [
    ['agent.flow.json', fs.readFileSync(path.join(root, valid), 'utf8')],
    ['sample.flow.ts', `export default { schema: 'flow-review/0', name: 'Sample TypeScript', surface: 'agent-cli', steps: [{ run: ['node', '--version'] }] };`],
  ];
  for (const [name, content] of formats) {
    fs.writeFileSync(path.join(cwd, 'flows', name), content);
    for (const args of [[], [pattern]]) {
      const result = spawnSync(process.execPath, [bin, 'validate', ...args], { cwd, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stdout.includes(name), result.stdout);
    }
    fs.rmSync(path.join(cwd, 'flows', name));
  }
});
