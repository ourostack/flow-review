// Pointer gestures: a right-click, a long press and a drag, onto another target or by an offset, with a capture taken
// while the pointer is still down. The fixture page answers each the way a person's pointer makes it, and its mid-drag
// state has faint words a contrast check finds.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validate } from '../lib/schema.mjs';
import { policyOf } from '../lib/load.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, '.scratch', 'pointer');

let ran;
const run = () => (ran ??= (() => {
  fs.rmSync(out, { recursive: true, force: true });
  const r = spawnSync(process.execPath, ['bin/flow-review.mjs', 'run', 'test/fixtures/pointer/flows/*.flow.json', '--out', out, '--fail-on', 'none'], { cwd: root, encoding: 'utf8', env: { ...process.env, FLOW_REVIEW_WORKERS: '1' } });
  assert.equal(r.status, 0, r.stderr);
  const findings = fs.readFileSync(path.join(out, 'findings.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const report = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'));
  return { findings, report };
})());
const at = (findings, step, check) => findings.filter((f) => f.step === step && f.check === check);

test.after(() => fs.rmSync(out, { recursive: true, force: true }));

test('a right-click opens the menu, a long press is long, and a drag lands where it was sent', { timeout: 120_000 }, () => {
  const { findings } = run();
  for (const step of ['menu', 'longpress', 'drag', 'lifted', 'dropped', 'offset']) {
    const s = at(findings, step, 'step');
    assert.equal(s.length, 1, `${step} ran once`);
    assert.ok(s[0].pass, `${step}: ${s[0].measured}`);
  }
  assert.equal(findings.filter((f) => !f.pass && f.check !== 'contrast').length, 0, JSON.stringify(findings.filter((f) => !f.pass && f.check !== 'contrast')));
});

test('a capture during a drag measures the page while the pointer is down', { timeout: 120_000 }, () => {
  const { findings, report } = run();
  assert.ok(report.captures.some((c) => c.step === 'mid-drag'), 'the mid-drag moment is captured');
  assert.ok(at(findings, 'mid-drag', 'contrast').some((f) => !f.pass && f.selector === '#moving'), `the mid-drag state was measured: ${JSON.stringify(at(findings, 'mid-drag', 'contrast'))}`);
  for (const moment of ['before', 'after']) assert.equal(at(findings, moment, 'contrast').filter((f) => !f.pass).length, 0, `nothing faint ${moment} the drag`);
});

test('a drag says where to, and only the verbs that use them take ms, during, to and steps', () => {
  const flow = (act) => ({ name: 'x', surface: 'web', app: { url: 'http://127.0.0.1:1/' }, steps: [{ act }] });
  const ok = (act) => assert.deepEqual(validate('flow', flow(act)), [], JSON.stringify(act));
  const bad = (act, why) => assert.ok(validate('flow', flow(act)).length > 0, why);
  ok({ verb: 'contextmenu', role: 'button', name: 'Ada' });
  ok({ verb: 'longpress', role: 'button', name: 'Ada', ms: 800 });
  ok({ verb: 'drag', role: 'button', name: 'Recent', to: { role: 'button', name: 'Pinned', at: 'top' }, steps: 12, during: [{ capture: { moment: 'mid' } }] });
  ok({ verb: 'drag', selector: '#card', to: { dx: 40, dy: -10 } });
  ok({ verb: 'drag', selector: '#card', to: { dy: 80 } });
  bad({ verb: 'drag', selector: '#card' }, 'a drag without to');
  bad({ verb: 'drag', selector: '#card', to: {} }, 'to names nothing');
  bad({ verb: 'drag', selector: '#card', to: { role: 'button', dx: 4 } }, 'to is a target or an offset, not both');
  bad({ verb: 'drag', selector: '#card', to: { role: 'button', at: 'left' } }, 'at is top, center or bottom');
  bad({ verb: 'drag', selector: '#card', to: { dx: 4 }, steps: 0 }, 'at least one step');
  bad({ verb: 'drag', selector: '#card', to: { dx: 4 }, ms: 100 }, 'a drag takes no ms');
  bad({ verb: 'longpress', selector: '#x', during: [] }, 'a long press takes no during');
  bad({ verb: 'click', selector: '#x', to: { dx: 4 } }, 'only a drag takes to');
  bad({ verb: 'hold', key: 'a', steps: 3 }, 'only a drag takes steps');
});

test('a long press\'s wait and a drag\'s steps count towards the cell\'s time limit', () => {
  const flow = (act) => ({ name: 'x', surface: 'web', steps: [{ act }] });
  assert.equal(policyOf(flow({ verb: 'longpress', selector: '#x', ms: 150_000 })).timeouts.cellMs, 180_000);
  assert.equal(policyOf(flow({ verb: 'drag', selector: '#x', to: { dx: 1 }, during: [{ waitFor: { selector: '#slow', ms: 200_000 } }] })).timeouts.cellMs, 230_000);
});
