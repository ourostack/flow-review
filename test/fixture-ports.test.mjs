// node --test runs test files side by side, so no two may serve a flow on one port: the second finds the first's server
// there, its cells don't run, and it fails for a reason its own output hardly shows (#576).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discover } from '../lib/load.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Its one flow is refused before its app starts.
const RUNS_NOTHING = ['headless.test.mjs'];

test('no two test files serve a flow on the same port', () => {
  const users = new Map();
  for (const file of fs.readdirSync(path.join(root, 'test')).filter((f) => f.endsWith('.test.mjs') && !RUNS_NOTHING.includes(f))) {
    const globs = fs.readFileSync(path.join(root, 'test', file), 'utf8').match(/(test\/fixtures|examples)\/[^'"`\s#]*\.flow\.[\w{},]+/g) ?? [];
    for (const flow of (globs.length ? discover(globs, root) : [])) {
      for (const [, port] of fs.readFileSync(path.join(root, flow), 'utf8').matchAll(/127\.0\.0\.1:(\d+)/g)) users.set(port, (users.get(port) ?? new Set()).add(file));
    }
  }
  assert.ok(users.size >= 10, `found the fixtures' ports: ${[...users.keys()]}`);
  assert.deepEqual([...users].filter(([, files]) => files.size > 1).map(([port, files]) => `${port}: ${[...files].join(', ')}`), []);
});
