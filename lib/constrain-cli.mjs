// flow-review constrain: the command line for the constrained computer.
import { parseOptions } from './cli-args.mjs';
import os from 'node:os';
import { PROFILES, DEFAULT_PROFILE, resolveSettings } from './constrain-profile.mjs';
import { launchConstrained, pickMechanisms, assertSandboxedHost, DEFAULT_TIMEOUT_MINUTES, DEFAULT_TOLERANCE, DEFAULT_BURST_TOLERANCE, SANDBOX_ENV } from './constrain.mjs';
import { startDelayProxy } from './constrain-proxy.mjs';

export const CONSTRAIN_USAGE = `  flow-review constrain [--profile ${DEFAULT_PROFILE}] [--cpu n] [--memory-mb n] [--disk-latency-ms n] [--disk-mb-per-sec n]
                        [--net-latency-ms n] [--net-down-kbps n] [--net-up-kbps n] [--tolerance ${DEFAULT_TOLERANCE}]
                        [--burst-tolerance ${DEFAULT_BURST_TOLERANCE}] [--cpu-mechanism auto|duty-cycle|hard-cap] [--timeout-minutes ${DEFAULT_TIMEOUT_MINUTES}] [--summary <file>] -- <command> [args...]
      Runs a command, and everything it starts, on a constrained computer (profiles: ${Object.keys(PROFILES).join(', ')}):
      CPU n times slower, memory capped, Node's file system calls slowed and the network slowed through a local proxy
      (HTTP_PROXY). It measures the CPU slowdown first, on long work and on short tasks, correcting the constraint until
      long work is on target, and doesn't run the command unless long work is within --tolerance and short tasks within
      --burst-tolerance (exit 4). Prints a banner, sets FLOW_REVIEW_CONSTRAINED for the command's harness, and writes a summary
      (flow-review schema constrained) to --summary. Exits with the command's code, or 3 when the tree went over the
      memory cap, or 5 when it went past --timeout-minutes. A cpu of 1, or a 0, turns that part off. Every process it
      starts is killed when it ends or times out. It runs only on a CI runner (GITHUB_ACTIONS=true or CI=true) or on a
      disposable machine that sets ${SANDBOX_ENV}=1, and refuses (exit 2) anywhere else, starting nothing.
  flow-review constrain --print [--profile ...] [overrides]
      Prints the settings and the mechanisms this computer would use, without running anything.
  flow-review constrain --proxy [--net-latency-ms n] [--net-down-kbps n] [--net-up-kbps n] [--port n]
      Runs only the slow-network proxy, printing its URL, until stopped. Also only on a CI runner or a sandbox.`;

const OPTIONS = {
  profile: { type: 'string' }, cpu: { type: 'string' }, 'memory-mb': { type: 'string' }, 'disk-latency-ms': { type: 'string' }, 'disk-mb-per-sec': { type: 'string' },
  'net-latency-ms': { type: 'string' }, 'net-down-kbps': { type: 'string' }, 'net-up-kbps': { type: 'string' }, tolerance: { type: 'string' }, 'burst-tolerance': { type: 'string' }, 'cpu-mechanism': { type: 'string' }, 'timeout-minutes': { type: 'string' },
  summary: { type: 'string' }, print: { type: 'boolean' }, proxy: { type: 'boolean' }, port: { type: 'string' }, help: { type: 'boolean', short: 'h' },
};

/** The settings the options ask for. */
export function settingsFromOptions(o) {
  return resolveSettings(o.profile ?? DEFAULT_PROFILE, {
    cpu: o.cpu, memoryMB: o['memory-mb'],
    disk: { latencyMs: o['disk-latency-ms'], mbPerSec: o['disk-mb-per-sec'] },
    network: { latencyMs: o['net-latency-ms'], downKbps: o['net-down-kbps'], upKbps: o['net-up-kbps'] },
  });
}

export async function constrainMain(argv, { log = console.error, out = console.log } = {}) {
  const dash = argv.indexOf('--');
  const own = dash >= 0 ? argv.slice(0, dash) : argv;
  const [command, ...args] = dash >= 0 ? argv.slice(dash + 1) : [];
  let o;
  let settings;
  try {
    ({ values: o } = parseOptions({ args: own, options: OPTIONS, allowPositionals: false }));
    if (o.help) { out(CONSTRAIN_USAGE); return 0; }
    settings = settingsFromOptions(o);
  } catch (e) {
    log(`flow-review constrain: ${e.message}`);
    return 2;
  }
  if (o.print) {
    try {
      out(JSON.stringify({ ...settings, platform: `${process.platform}-${process.arch}`, cpus: os.availableParallelism(), mechanisms: pickMechanisms(settings, { cpuMechanism: o['cpu-mechanism'] ?? 'auto' }) }, null, 2));
      return 0;
    } catch (e) { log(`flow-review constrain: ${e.message}`); return 2; }
  }
  // Nothing past here starts unless this host is a CI runner or a declared sandbox.
  try {
    assertSandboxedHost(process.env);
  } catch (e) {
    log(`flow-review constrain: ${e.message}`);
    return 2;
  }
  if (o.proxy) {
    const proxy = await startDelayProxy({ ...settings.network, port: o.port ? Number(o.port) : 0 });
    out(proxy.url);
    await new Promise((resolve) => { for (const s of ['SIGINT', 'SIGTERM']) process.once(s, resolve); });
    await proxy.close();
    return 0;
  }
  if (!command) {
    log('flow-review constrain: put the command to run after --, as in: flow-review constrain -- npm test');
    return 2;
  }
  const tolerance = o.tolerance === undefined ? DEFAULT_TOLERANCE : Number(o.tolerance);
  if (!(tolerance > 0 && tolerance < 1)) { log(`flow-review constrain: --tolerance is a fraction between 0 and 1, such as ${DEFAULT_TOLERANCE}`); return 2; }
  const burstTolerance = o['burst-tolerance'] === undefined ? DEFAULT_BURST_TOLERANCE : Number(o['burst-tolerance']);
  if (!(burstTolerance > 0 && burstTolerance < 1)) { log(`flow-review constrain: --burst-tolerance is a fraction between 0 and 1, such as ${DEFAULT_BURST_TOLERANCE}`); return 2; }
  const timeoutMinutes = o['timeout-minutes'] === undefined ? DEFAULT_TIMEOUT_MINUTES : Number(o['timeout-minutes']);
  if (!(timeoutMinutes > 0)) { log(`flow-review constrain: --timeout-minutes is a number of minutes above 0, such as ${DEFAULT_TIMEOUT_MINUTES}`); return 2; }
  let run;
  try {
    run = launchConstrained(command, args, { settings, tolerance, burstTolerance, cpuMechanism: o['cpu-mechanism'] ?? 'auto', summary: o.summary ?? null, log, timeoutMinutes });
  } catch (e) {
    log(`flow-review constrain: ${e.message}`);
    return 2;
  }
  const forward = (s) => run.stop(s);
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, forward);
  let summary;
  try {
    summary = await run.done;
  } catch (e) {
    log(`flow-review constrain: ${e.message}`);
    return 2;
  } finally {
    for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(s, forward);
  }
  if (summary.timedOut) return 5;
  if (summary.cpu.within === false) return 4;
  if (summary.capsHit.length) return 3;
  if (summary.error && summary.exitCode === null) return 2;
  return summary.exitCode === 0 ? 0 : summary.exitCode ?? 1;
}
