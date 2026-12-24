// A constrained tree for the lift test: times the calibration loop (iterations given) again and again, a pause between,
// and appends each time to a file as a JSON line, so the harness can tell lifted timings from constrained ones. It ends
// when the harness writes `<file>.stop`, or after `count` timings if that never comes.
import fs from 'node:fs';
import { baseline, timeSpin } from '../../../lib/constrain-calibrate.mjs';

const [iterations, file, count] = process.argv.slice(2);
// Until V8 settles on its fastest code for the loop, it runs about 3.5 times slower: as much as the constraint slows it.
baseline(20);
for (let k = 0; k < Number(count) && !fs.existsSync(`${file}.stop`); k++) {
  const ms = timeSpin(Number(iterations), 1);
  fs.appendFileSync(file, `${JSON.stringify({ k, ms })}\n`);
  await new Promise((r) => setTimeout(r, 100));
}
