// `npm init` writes "type": "commonjs" since npm 11, and no type before that. A flow written as a module loads in both,
// and so does everything Node already loaded as CommonJS: from a checkout, and installed under node_modules, where
// flow-review strips its own types. CI also runs this on the oldest Node it supports, where a load hook changes `require`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const flow = (name) => `{ name: ${name}, surface: "web", app: { url: "http://127.0.0.1:1/" }, steps: [{ goto: "/" }] }`;
const FILES = {
  'module.flow.ts': `// Not module.exports.\nimport { defineFlow } from "@ourostack/flow-review";\nimport { name } from "./name.ts";\nexport default defineFlow(${flow('name')});`,
  'name.ts': 'const name: string = "a module"; export { name };',
  'module.flow.js': `export default ${flow('"a module in JavaScript"')};`,
  'meta.flow.ts': `const here: string = import.meta.url;\nconst name = await Promise.resolve(here && "awaits before it exports");\nexport default ${flow('name')};`,
  'commonjs.flow.js': `const { name } = require("./name.js");\nmodule.exports = ${flow('name')};`,
  'name.js': '/*\nexport the name, for a flow\n*/\nObject.assign(exports, { name: `CommonJS that reads like a module\nimport x from "y"` });',
  'commonjs.flow.ts': `import type { Flow } from "@ourostack/flow-review";\nconst path = require("node:path");\nmodule.exports = ${flow('path.basename("a/CommonJS in TypeScript") as string')};`,
  'requires-module.flow.js': `const { name } = require("./module.mjs");\nmodule.exports = ${flow('name')};`,
  'requires-module.flow.ts': `const { name } = require("./module.mjs");\nmodule.exports = ${flow('name as string')};`,
  'module.mjs': 'export const name = "a module that CommonJS requires";',
  'requires-unsaid.flow.js': `const { name } = require("./name.ts");\nmodule.exports = ${flow('name')};`,
  'requires-again.flow.js': `require("./name.ts");\ndelete require.cache[require.resolve("./name.ts")];\nmodule.exports = ${flow('require("./name.ts").name')};`,
  'cache.flow.ts': `import app from "./app.js";\nexport default ${flow('app.name')};`,
  'app.js': 'module.exports = { name: `an app that reads require.cache: ${Object.keys(require.cache).includes(__filename)}` };',
  // Requiring name.ts takes a load hook, which must be gone again before app.js loads.
  'cache-later.flow.ts': `import "./requires-unsaid.js";\nconst { default: app } = await import("./app.js");\nexport default ${flow('app.name')};`,
  'requires-unsaid.js': 'require("./name.ts");',
  'cache-itself.flow.ts': `const name: string = \`a flow that reads require.cache: ${"${Object.keys(require.cache).includes(__filename)}"}\`;\nmodule.exports = ${flow('name')};`,
};

const PLACES = {
  'a checkout': () => root,
  node_modules: (project) => {
    const pkg = path.join(project, 'node_modules', '@ourostack', 'flow-review');
    for (const part of ['bin', 'lib', 'schema', 'actions', 'package.json']) fs.cpSync(path.join(root, part), path.join(pkg, part), { recursive: true });
    return pkg;
  },
};

for (const [place, install] of Object.entries(PLACES)) for (const type of ['commonjs', undefined]) {
  test(`every flow loads from ${place}, without a warning, in a project whose type is ${type}`, () => {
    // Inside the repository, so an installed copy finds its dependencies in the repository's own node_modules.
    fs.mkdirSync(path.join(root, '.scratch'), { recursive: true });
    const project = fs.mkdtempSync(path.join(root, '.scratch', 'project %#-'));
    try {
      const bin = path.join(install(project), 'bin', 'flow-review.mjs');
      fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ type }));
      fs.mkdirSync(path.join(project, 'flows'));
      for (const [name, source] of Object.entries(FILES)) fs.writeFileSync(path.join(project, 'flows', name), source);
      for (const name of Object.keys(FILES).filter((f) => f.includes('.flow.'))) {
        const r = spawnSync(process.execPath, [bin, 'validate', `flows/${name}`], { cwd: project, encoding: 'utf8' });
        assert.equal(r.status, 0, `${name}: ${r.stderr}`);
        assert.doesNotMatch(r.stderr, /Warning/, name);
        assert.doesNotMatch(r.stdout, /require\.cache: false/, name);
      }
      // A project's own loader, given to Node, is a load hook too.
      fs.writeFileSync(path.join(project, 'loader.mjs'), 'import module from "node:module";\nmodule.registerHooks({ load: (url, context, next) => next(url, context) });');
      const r = spawnSync(process.execPath, ['--import', './loader.mjs', bin, 'validate', 'flows/commonjs.flow.ts'], { cwd: project, encoding: 'utf8' });
      assert.equal(r.status, 0, `with a loader: ${r.stderr}`);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });
}
