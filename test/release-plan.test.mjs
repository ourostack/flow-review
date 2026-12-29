// What the release workflow releases, on small Git repositories made here.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { nextVersion, plan } from '../scripts/release-plan.mjs';

function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-review-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const commit = (files) => {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    }
    git('add', '-A');
    git('commit', '-q', '-m', 'change');
    return git('rev-parse', 'HEAD');
  };
  commit({ 'package.json': '{"version":"0.6.8"}', '.github/workflows/ci.yml': 'one', 'lib/a.mjs': '0' });
  git('tag', 'v0.6.8');
  return { git, commit, next: (passed = () => true) => plan({ git, passed, main: 'main' }) };
}

test('the version is the next patch, or package.json\'s when it was raised', () => {
  assert.equal(nextVersion('v0.6.8', '0.6.8'), '0.6.9');
  assert.equal(nextVersion('v0.6.12', '0.6.8'), '0.6.13');
  assert.equal(nextVersion('v0.6.12', '0.7.0'), '0.7.0');
  assert.equal(nextVersion('v0.10.0', '0.9.9'), '0.10.1');
});

test('the newest commit whose checks passed is released, and older merges go with it', async (t) => {
  const { commit, next } = repo(t);
  assert.match((await next()).why, /nothing people install has changed since v0\.6\.8/);
  commit({ 'lib/a.mjs': '1' });
  const second = commit({ 'lib/a.mjs': '2' });
  const third = commit({ 'lib/a.mjs': '3' });
  assert.deepEqual(await next(), { sha: third, previous: 'v0.6.8', version: '0.6.9' });
  assert.equal((await next((sha) => sha !== third)).sha, second, 'a commit still being checked waits');
  assert.match((await next(() => false)).why, /checks \(ci-ok, xray\) passed/);
});

test('after a release, whose tag is a commit off main, only what merged since is new', async (t) => {
  const { git, commit, next } = repo(t);
  const first = commit({ 'lib/a.mjs': '1' });
  git('checkout', '-q', '--detach', first);
  commit({ 'package.json': '{"version":"0.6.10"}' });
  git('tag', 'v0.6.9');
  git('tag', 'v0.6.10');
  git('checkout', '-q', 'main');
  assert.match((await next()).why, /since v0\.6\.10/, 'v0.6.10 is newer than v0.6.9');
  const sha = commit({ 'lib/a.mjs': '2' });
  assert.deepEqual(await next(), { sha, previous: 'v0.6.10', version: '0.6.11' });
});

test('a change to tests or docs alone waits for the next release', async (t) => {
  const { commit, next } = repo(t);
  commit({ 'test/a.test.mjs': '1', 'README.md': '1' });
  assert.match((await next()).why, /nothing people install/);
});

test('a commit older than main\'s workflow files is never pushed', async (t) => {
  const { commit, next } = repo(t);
  commit({ 'lib/a.mjs': '1' });
  const newest = commit({ '.github/workflows/ci.yml': 'two' });
  assert.match((await next((sha) => sha !== newest)).why, /workflow files changed after/);
  assert.equal((await next()).sha, newest);
});

test('a change that main took back is not released', async (t) => {
  const { commit, next } = repo(t);
  commit({ 'lib/a.mjs': '1' });
  commit({ 'lib/a.mjs': '0' });
  assert.match((await next()).why, /nothing people install/);
});

test('the release workflow finds the README\'s install line', () => {
  const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const pattern = /grep -m1 -oE '([^']+)' README\.md/.exec(read('.github/workflows/release.yml'))[1];
  assert.match(new RegExp(pattern).exec(read('README.md'))?.[0] ?? '', /^npm install .*#semver:0\.x$/);
});

test('the Action examples pin no version that the next release makes stale', () => {
  for (const file of ['README.md', 'docs/gating.md', 'docs/writing-a-flow.md']) {
    const text = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /ourostack\/flow-review@v\d+\.\d+/, file);
    if (/ourostack\/flow-review@<release tag>/.test(text)) assert.match(text, /github\.com\/ourostack\/flow-review\/releases\/latest/, `${file} says where the tag is`);
  }
});
