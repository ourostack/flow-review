// A sandboxed srcdoc frame (a message body) refuses WebKit's flow-review script; that is not the page's error.
// FLOW_REVIEW_ENGINE=webkit runs it there, as CI's test (webkit) job does.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ENGINE } from './helpers.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, '.scratch', 'test-sandbox-frame');

test('a sandboxed srcdoc frame is no page error, and a page error still fails', { timeout: 120_000 }, () => {
  fs.rmSync(out, { recursive: true, force: true });
  const r = spawnSync(process.execPath, ['bin/flow-review.mjs', 'run', 'test/fixtures/sandbox/flows/sandbox.flow.json', '--engine', ENGINE, '--out', out, '--fail-on', 'none'], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const errors = fs.readFileSync(path.join(out, 'findings.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((f) => f.check === 'errors' && !f.pass);
  assert.deepEqual(errors.map((f) => f.measured), ['console: the page itself failed'], `${r.stdout}\n${r.stderr}\n${fs.readFileSync(path.join(out, 'findings.jsonl'), 'utf8').slice(0, 1500)}`);
});
