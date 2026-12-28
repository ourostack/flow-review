// Runs under flow-review constrain: times the calibration loop in a grandchild (so the whole tree is shown slowed, not
// just the first process), times file-system calls, and makes one request through the proxy it was given.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';

const [iterations, url] = process.argv.slice(2);
// The grandchild settles the loop first (baseline): until V8 has its fastest code for it, it runs about 3.5 times slower,
// and a run timed before that against one timed after read 1.15× or 8× for a constraint of 4×.
// V8 compiles that code on another thread, and when it loses the race the loop can stay slow for good (2 of 180 runs under
// this constraint on Linux). Compiled on the loop's own thread, it was fast in all 360.
const grandchild = spawnSync(process.execPath, ['--no-concurrent-recompilation', '--input-type=module', '-e', `import { timeSpin, baseline } from ${JSON.stringify(new URL('../../../lib/constrain-calibrate.mjs', import.meta.url).href)}; baseline(20); console.log(timeSpin(${Number(iterations)}, 3));`], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } });
const out = { grandchildMs: Number(grandchild.stdout.trim()), env: process.env.FLOW_REVIEW_CONSTRAINED ? JSON.parse(process.env.FLOW_REVIEW_CONSTRAINED) : null, proxy: process.env.HTTP_PROXY ?? null };
let t = performance.now();
for (let i = 0; i < 5; i++) fs.statSync(process.execPath);
out.statMs = performance.now() - t;
if (url && out.proxy) {
  const proxy = new URL(out.proxy);
  t = performance.now();
  await new Promise((resolve, reject) => http.get({ host: proxy.hostname, port: proxy.port, path: url }, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject));
  out.requestMs = performance.now() - t;
}
console.log(`TREE ${JSON.stringify(out)}`);
