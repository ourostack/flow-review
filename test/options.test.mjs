import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const flow = 'test/fixtures/flows/agent.flow.json';
const cliWith = (env, ...args) => spawnSync(process.execPath, ['bin/flow-review.mjs', ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, ...env } });
const cli = (...args) => cliWith({}, ...args);

test('empty check selections are refused before replacing a report', (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-review-options-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  fs.writeFileSync(path.join(out, 'report.json'), 'previous report');
  for (const option of ['--fail-on', '--only']) {
    for (const value of ['', ' ', ',', 'fields,', ',fields', 'fields, ,exit']) {
      const r = cli('run', flow, '--out', out, option, value);
      assert.equal(r.status, 2, `${option} ${JSON.stringify(value)}: ${r.stderr}`);
      assert.match(r.stderr, /checks are .*axe.*fields/, r.stderr);
      assert.equal(fs.readFileSync(path.join(out, 'report.json'), 'utf8'), 'previous report');
    }
  }
  for (const option of ['--engine', '--engines']) {
    for (const value of ['', 'chromium,']) {
      const r = cli('run', flow, '--out', out, option, value);
      assert.equal(r.status, 2, `${option} ${JSON.stringify(value)}: ${r.stderr}`);
      assert.match(r.stderr, /engines are chromium, webkit, msedge/);
    }
  }
  const merge = cli('merge', '--out', out, '--fail-on', '');
  assert.equal(merge.status, 2, merge.stderr);
  assert.match(merge.stderr, /checks are .*axe.*fields/);
});

test('repeated scalar options are refused instead of dropping a value', () => {
  for (const args of [
    ['run', flow, '--cells', 'typo', '--cells', 'agent'],
    ['run', flow, '--cells=agent', '--cells=typo'],
    ['run', flow, '--fail-on', 'fields', '--fail-on', 'none'],
    ['run', flow, '--only', 'fields', '--only', 'exit'],
    ['run', flow, '--engine', 'chromium', '--engines', 'webkit'],
    ['parity', 'run', 'missing.json', '--only', 'first', '--only', 'second'],
    ['constrain', '--print', '--cpu', '1', '--cpu', '2'],
  ]) {
    const r = cli(...args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, /more than once|only one of them/, r.stderr);
  }
});

test('engines named in the environment follow the same rule, and a blank one means the default', (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-review-options-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  fs.writeFileSync(path.join(out, 'report.json'), 'previous report');
  for (const value of [',', 'chromium,', 'chromium, ,webkit']) {
    const r = cliWith({ FLOW_REVIEW_ENGINE: value }, 'run', flow, '--out', out);
    assert.equal(r.status, 2, `${JSON.stringify(value)}: ${r.stderr}`);
    assert.match(r.stderr, /FLOW_REVIEW_ENGINE .*engines are chromium, webkit, msedge/);
    assert.equal(fs.readFileSync(path.join(out, 'report.json'), 'utf8'), 'previous report');
  }
  for (const value of ['', ' ', 'chromium, webkit']) assert.equal(cliWith({ FLOW_REVIEW_ENGINE: value }, 'validate', flow).status, 0, JSON.stringify(value));
  assert.equal(cliWith({ FLOW_REVIEW_ENGINE: ',' }, 'list', flow, '--engine', 'webkit').status, 0);
});

test('a blank comparison or profile is refused instead of skipped', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-review-options-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const known = path.join(dir, 'known.json');
  fs.writeFileSync(known, JSON.stringify({ about: 'none yet', entries: [] }));
  assert.equal(cli('known-failing', '--check', known).status, 0);
  assert.equal(cli('known-failing', '--check', known, '--base', path.join(dir, 'missing.json')).status, 0);
  const base = cli('known-failing', '--check', known, '--base', '');
  assert.equal(base.status, 2, base.stderr);
  assert.match(base.stderr, /--base is blank/);
  const constrained = cli('run', flow, '--constrained', '');
  assert.equal(constrained.status, 2, constrained.stderr);
  assert.match(constrained.stderr, /profiles are .*old-windows-laptop/);
});

test('a switch given twice still means on, so judge reads every file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-review-options-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({ captures: [], moments: [] }));
  fs.writeFileSync(path.join(dir, 'findings.jsonl'), '');
  const r = cli('judge', '--merge', path.join(dir, 'a.json'), '--merge', path.join(dir, 'b.json'), '--report', dir);
  assert.match(r.stderr, /a\.json: not JSON[^]*b\.json: not JSON/);
  assert.match(cli('--help').stdout, /only merge --flows repeats/);
});

test('an action engine of only spaces installs the default browser', (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-review-action-engine-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const action = fs.readFileSync(path.join(root, 'action.yml'), 'utf8');
  const script = action.split('    - name: Browsers for the engines')[1].split('      run: |\n')[1].split('    # Browser builds are per OS')[0].replace(/^        /gm, '');
  for (const [ENGINE, browsers] of [['', 'chromium'], [' ', 'chromium'], ['chromium, webkit', 'chromium webkit']]) {
    const GITHUB_OUTPUT = path.join(out, 'output');
    fs.rmSync(GITHUB_OUTPUT, { force: true });
    const r = spawnSync('bash', ['-e', '-c', script], { encoding: 'utf8', env: { ...process.env, ENGINE, GITHUB_OUTPUT } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(GITHUB_OUTPUT, 'utf8').split('\n')[0], `browsers=${browsers}`);
  }
});

test('omitted selections, none and repeated merge flows remain supported', (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-review-options-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const defaultRun = cli('run', flow, '--out', path.join(out, 'default'));
  assert.equal(defaultRun.status, 1, defaultRun.stderr);
  const none = cli('run', flow, '--out', path.join(out, 'none'), '--fail-on', 'none');
  assert.equal(none.status, 0, none.stderr);
  const selected = cli('run', flow, '--out', path.join(out, 'selected'), '--only', 'fields,exit', '--fail-on', 'fields');
  assert.equal(selected.status, 1, selected.stderr);
  const merged = cli('merge', '--out', path.join(out, 'merge'), '--fail-on', 'none',
    '--flows', flow, '--flows', 'test/fixtures/coverage/gated.flow.json');
  assert.equal(merged.status, 3, merged.stderr);
  const report = JSON.parse(fs.readFileSync(path.join(out, 'merge', 'report.json'), 'utf8'));
  assert.equal(report.coverage.missing.length, 2);
});

test('the action omits a blank only input and passes a blank fail-on input', (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-review-action-options-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const action = fs.readFileSync(path.join(root, 'action.yml'), 'utf8');
  const script = action.split('    - name: flow-review ${{ inputs.command }}')[1].split('      run: |\n')[1].split('    - name: Upload the report')[0].replace(/^        /gm, '');
  const env = { ...process.env, GITHUB_ACTION_PATH: root, CMD: 'run', FLOWS: flow, SHARD: '1/1', ONLY: '', OUT: path.join(out, 'report'), GITHUB_OUTPUT: path.join(out, 'output'), GITHUB_STEP_SUMMARY: path.join(out, 'summary') };
  for (const [CMD, FLOW_REVIEW_ENGINE, failOn, expected] of [['run', '', 'any', 1], ['run', '', '', 2], ['run', 'chromium,', 'any', 2], ['merge', 'chromium,', 'any', 2], ['run', ' ', 'any', 1], ['merge', ' ', 'any', 3]]) {
    const r = spawnSync('bash', ['-e', '-c', script], { cwd: root, encoding: 'utf8', env: { ...env, CMD, FLOW_REVIEW_ENGINE, FAIL_ON: failOn, REPORTS: '', COVERAGE: 'gated' } });
    assert.equal(r.status, 0, r.stderr);
    if (expected === 2) assert.match(r.stderr, /has an empty part/);
    assert.match(fs.readFileSync(env.GITHUB_OUTPUT, 'utf8'), new RegExp(`exit-code=${expected}(?:\\n|$)`));
    fs.rmSync(env.GITHUB_OUTPUT);
    fs.rmSync(env.OUT, { recursive: true, force: true });
  }
});
