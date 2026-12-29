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
    assert.ok(r.stderr.includes(`flows found are ${valid}`), r.stderr);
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

test('a flow file whose name has glob characters is found by its own name', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-names-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, 'flows'));
  for (const name of ['[slug]', '{x,y}', 'a']) {
    const flow = { schema: 'flow-review/0', name, surface: 'agent-cli', steps: [{ run: ['node', '--version'] }] };
    fs.writeFileSync(path.join(cwd, 'flows', `${name}.flow.json`), JSON.stringify(flow));
  }
  const validate = (...args) => spawnSync(process.execPath, [path.join(root, 'bin/flow-review.mjs'), 'validate', ...args], { cwd, encoding: 'utf8' });
  for (const [args, names] of [
    [['flows/[slug].flow.json'], ['[slug]']],
    [['flows/a.flow.json', 'flows/[slug].flow.json', 'flows/{x,y}.flow.json'], ['[slug]', 'a', '{x,y}']],
    [['flows/[ab].flow.json'], ['a']],
    [['flows/{a,missing}.flow.json'], ['a']],
  ]) {
    const r = validate(...args);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual([...r.stdout.matchAll(/^ok flows\/(.+)\.flow\.json:/gm)].map((m) => m[1]), names);
  }
  // Longer than a file name may be, so it can't be looked up as one.
  const long = (name) => `flows/{${name},${Array.from({ length: 20 }, (_, i) => `another-long-flow-name-${i}`).join(',')}}.flow.json`;
  const found = validate(long('a'));
  assert.equal(found.status, 0, found.stderr);
  assert.match(found.stdout, /^ok flows\/a\.flow\.json:/m);
  const missed = validate(long('b'));
  assert.equal(missed.status, 2, missed.stderr);
  assert.match(missed.stderr, /no flow files match .*; flows found are .*flows\/a\.flow\.json/);
  const none = validate('flows/[zz].flow.json');
  assert.equal(none.status, 2, none.stderr);
  assert.match(none.stderr, /no flow files match flows\/\[zz\]\.flow\.json; flows found are .*flows\/a\.flow\.json/);
});

test('a misspelt flow name lists the flows there are, of every type and up to 20', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-listed-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const validate = () => spawnSync(process.execPath, [path.join(root, 'bin/flow-review.mjs'), 'validate', 'flows/typo.flow.json'], { cwd, encoding: 'utf8' });
  const nothing = validate();
  assert.equal(nothing.status, 2, nothing.stderr);
  assert.match(nothing.stderr, /no flow files match flows\/typo\.flow\.json; none were found under flows\/ either/);
  fs.mkdirSync(path.join(cwd, 'flows'));
  for (const type of ['ts', 'mts', 'js', 'mjs', 'json']) {
    const file = path.join(cwd, 'flows', `checkout.flow.${type}`);
    fs.writeFileSync(file, '');
    const r = validate();
    assert.equal(r.status, 2, r.stderr);
    assert.ok(r.stderr.includes(`flows found are flows/checkout.flow.${type}`), r.stderr);
    fs.rmSync(file);
  }
  for (let i = 0; i < 22; i++) fs.writeFileSync(path.join(cwd, 'flows', `f${i}.flow.json`), '');
  assert.match(validate().stderr, / and 2 more/);
});
