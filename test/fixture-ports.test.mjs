// node --test runs test files side by side, so no two may serve a flow on one port: the second finds the first's server
// there, its cells don't run, and it fails for a reason its own output hardly shows (#576).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discover, loadFlow } from '../lib/load.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Refused before its app starts, so it serves nothing.
const REFUSED = {
  'cells.test.mjs': ['test/fixtures/flows/web.flow.ts'],
  'headless.test.mjs': ['test/fixtures/routes/flows/goto-route.flow.json'],
};

test('no two test files serve a flow on the same port', async () => {
  const users = new Map();
  for (const file of fs.readdirSync(path.join(root, 'test')).filter((f) => f.endsWith('.test.mjs') && f !== path.basename(import.meta.url))) {
    const globs = fs.readFileSync(path.join(root, 'test', file), 'utf8').match(/(test\/fixtures|examples)\/[^'"`\s#]*\.flow\.[\w{},]+/g) ?? [];
    for (const name of globs.length ? discover(globs, root) : []) {
      if (REFUSED[file]?.includes(name)) continue;
      // Loaded, not read: a flow can take its app from another one it imports.
      const flow = await loadFlow(name, root);
      // A fixture's own script can take a port the flow doesn't name, such as its browser's debugging port.
      const named = JSON.stringify(flow);
      const scripts = new Set(named.match(/(?:test\/fixtures|examples)\/[\w./-]+\.mjs/g) ?? []);
      const said = [named, ...[...scripts].map((script) => fs.readFileSync(path.join(root, script), 'utf8'))].join('\n');
      for (const [, url, served, debugging] of said.matchAll(/(?:127\.0\.0\.1|localhost):(\d+)|serve\.mjs (\d+)|--remote-debugging-port=(\d+)/g)) {
        const port = url ?? served ?? debugging;
        users.set(port, (users.get(port) ?? new Set()).add(file));
      }
    }
  }
  assert.ok(users.size >= 10, `found the fixtures' ports: ${[...users.keys()]}`);
  assert.deepEqual([...users].filter(([, files]) => files.size > 1).map(([port, files]) => `${port}: ${[...files].join(', ')}`), []);
});
