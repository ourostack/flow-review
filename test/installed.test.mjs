// flow-review as a product has it: under node_modules, where Node strips no types. Every other test runs the checkout.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('installed under node_modules, the CLI starts, warns about nothing and runs a TypeScript flow in any project npm init makes', () => {
  fs.mkdirSync(path.join(root, '.scratch'), { recursive: true });
  // Inside the repository, so the package finds its dependencies in the repository's own node_modules.
  const product = fs.mkdtempSync(path.join(root, '.scratch', 'installed-'));
  try {
    const pkg = path.join(product, 'node_modules', '@ourostack', 'flow-review');
    for (const part of ['bin', 'lib', 'schema', 'actions', 'package.json']) fs.cpSync(path.join(root, part), path.join(pkg, part), { recursive: true });
    fs.mkdirSync(path.join(product, 'flows'));
    fs.writeFileSync(path.join(product, 'flows', 'node.flow.ts'), `import { defineFlow } from "@ourostack/flow-review";
import { name } from "./name.ts";
export default defineFlow({ name, surface: "agent-cli", app: { cli: ["node"] }, steps: [{ id: "version", run: ["--version"], expect: { exit: 0 } }] });
`);
    fs.writeFileSync(path.join(product, 'flows', 'name.ts'), 'export const name: string = "Installed: node says its version";\n');
    const cli = (...args) => spawnSync(process.execPath, [path.join(pkg, 'bin', 'flow-review.mjs'), ...args], { cwd: product, encoding: 'utf8' });

    const version = cli('--version');
    assert.equal(version.stderr, '');
    assert.equal(version.stdout.trim(), JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version);

    // npm init writes "commonjs" since npm 11 and no type before that.
    for (const type of ['module', 'commonjs', undefined]) {
      fs.writeFileSync(path.join(product, 'package.json'), JSON.stringify({ type }));
      const run = cli('run');
      assert.equal(run.status, 0, `type ${type}: ${run.stderr}`);
      assert.doesNotMatch(run.stderr, /Warning/, `type ${type}`);
      const report = JSON.parse(fs.readFileSync(path.join(product, 'report', 'report.json'), 'utf8'));
      assert.deepEqual([report.summary.units, report.summary.failures], [1, 0]);
    }
  } finally {
    fs.rmSync(product, { recursive: true, force: true });
  }
});

test('packing the package, as installing it from git does, warns about nothing', () => {
  const r = spawnSync('npm', ['pack', '--dry-run', '--ignore-scripts'], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /npm warn/);
});
