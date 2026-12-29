// Every lockfile here installs from the public npm registry. A computer whose own npm config names another feed writes
// that feed's address into the lockfile, and whoever can't reach it (a sandbox, a user of the action) can't install.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REGISTRY = 'https://registry.npmjs.org/';

/** The packages a lockfile would fetch from anywhere but the public registry, each with its address. */
function elsewhere(lock) {
  return Object.entries(lock.packages).filter(([, p]) => p.resolved && !p.link && !p.resolved.startsWith(REGISTRY)).map(([name, p]) => `${name} (${p.resolved})`);
}

test('every lockfile installs every package from the public npm registry', () => {
  const files = execFileSync('git', ['ls-files', 'package-lock.json', '**/package-lock.json', 'npm-shrinkwrap.json', '**/npm-shrinkwrap.json'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
  assert.ok(files.includes('package-lock.json'), `found ${files}`);
  for (const file of files) {
    const found = elsewhere(JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')));
    assert.deepEqual(found, [], `${file} names another host. For each package listed, set "resolved" and "integrity" to the dist.tarball and dist.integrity that \`npm view <name>@<version> dist --registry=${REGISTRY}\` prints, keeping the version.`);
  }
});

test('npm run in this repository uses the public registry in place of the one in the computer\'s own .npmrc', () => {
  assert.match(fs.readFileSync(path.join(root, '.npmrc'), 'utf8'), /^registry=https:\/\/registry\.npmjs\.org\/$/m);
});

test('the lockfile check finds another feed, a look-alike host and a git address, and passes the public registry', () => {
  const lock = (resolved) => ({ packages: { '': {}, 'node_modules/a': { version: '1.0.0', resolved } } });
  for (const bad of ['https://feed.example.com/npm/registry/a/-/a-1.0.0.tgz', 'https://registry.npmjs.org.example.com/a/-/a-1.0.0.tgz', 'git+ssh://git@github.com/example/a.git#0']) assert.deepEqual(elsewhere(lock(bad)), [`node_modules/a (${bad})`]);
  assert.deepEqual(elsewhere(lock(`${REGISTRY}a/-/a-1.0.0.tgz`)), []);
});
