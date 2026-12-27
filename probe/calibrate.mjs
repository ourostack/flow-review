// Calibrates again and again, and after each calibration measures the constraint it settled on for much longer.
import { launchConstrained } from '../lib/constrain.mjs';
import fs from 'node:fs';
const until = Date.now() + Number(process.argv[2]) * 60000;
const r2 = (x) => Math.round(x * 100) / 100;
while (Date.now() < until) {
  const truth = { base: [], con: [], baseEvents: [], events: [] };
  const t0 = Date.now();
  const probe = async ({ ctl, send, next, timeEvents }) => {
    truth.at = Date.now() - t0;
    for (let k = 0; k < 24; k++) {
      await ctl.lift(); send({ type: 'measure', samples: 1 }); truth.base.push(r2((await next('measured', 120000)).ms));
      truth.baseEvents.push((await timeEvents(send, next, 3, k * 3)).map(r2));
      await ctl.restore(); send({ type: 'measure', samples: 1 }); truth.con.push(r2((await next('measured', 120000)).ms));
      truth.events.push((await timeEvents(send, next, 4, k * 4)).map(r2));
    }
  };
  const s = await launchConstrained(process.execPath, ['-e', '0'], { retryBurst: false, probe, overrides: { memoryMB: 0, network: { latencyMs: 0, downKbps: 0, upKbps: 0 } }, log: null }).done;
  const c = s.cpu;
  const line = { p: s.platform, ms: Date.now() - t0, achieved: c.achieved, corrections: c.corrections, calibration: c.calibration, burst: c.burst, raw: c.rawBurst, truth, error: s.error, duty: c.duty };
  fs.appendFileSync('probe-calibrate.jsonl', `${JSON.stringify(line)}\n`);
  console.log(`RESULT ${c.achieved} burst ${c.burst?.achieved} corrections ${c.corrections} ${s.error ?? 'ok'}`);
}
