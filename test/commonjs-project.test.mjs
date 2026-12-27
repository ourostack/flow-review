// `npm init` writes "type": "commonjs" since npm 11, and no type before that. A flow written as a module loads in both,
// and so does everything Node already loaded as CommonJS.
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
};

for (const type of ['commonjs', undefined]) {
  test(`every flow loads, without a warning, in a project whose type is ${type}`, () => {
    const files = { ...FILES };
    // Node finds the format of a project without a type by itself; there a CommonJS flow can require a module too.
    if (!type) files['requires-module.flow.js'] = `const { name } = require("./name.ts");\nmodule.exports = ${flow('name')};`;
    fs.mkdirSync(path.join(root, '.scratch'), { recursive: true });
    const project = fs.mkdtempSync(path.join(root, '.scratch', 'project %#-'));
    try {
      fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ type }));
      fs.mkdirSync(path.join(project, 'flows'));
      for (const [name, source] of Object.entries(files)) fs.writeFileSync(path.join(project, 'flows', name), source);
      for (const name of Object.keys(files).filter((f) => f.includes('.flow.'))) {
        const r = spawnSync(process.execPath, [path.join(root, 'bin/flow-review.mjs'), 'validate', `flows/${name}`], { cwd: project, encoding: 'utf8' });
        assert.equal(r.status, 0, `${name}: ${r.stderr}`);
        assert.doesNotMatch(r.stderr, /Warning/, name);
      }
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });
}
