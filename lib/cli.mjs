import fs from 'node:fs';
import path from 'node:path';
import { parseOptions } from './cli-args.mjs';
import { run, merge, times, judgeMerge } from './run.mjs';
import { loadFlows, withEngineCells } from './load.mjs';
import { parseEngines, ENGINES } from './engines.mjs';
import { readKnownFailing, grown, DEFAULT_KNOWN_FAILING } from './known-failing.mjs';
import { unitsOf, partition, readTimes, parseShard, exactlyOnce, DEFAULT_TIMES } from './matrix.mjs';
import { SCHEMAS } from './schema.mjs';
import { CHECKS } from './constants.mjs';
import { markdown, readFindings, TOOL, momentInventory } from './report.mjs';
import { parityMain, PARITY_USAGE } from './parity-cli.mjs';
import { constrainMain, CONSTRAIN_USAGE } from './constrain-cli.mjs';
import { constrainedFromEnv, CONSTRAINED_ENV, PROFILES } from './constrain-profile.mjs';
import { defineCli, defineCommand } from './ouro-ui/registry/ouro/ax/ax-command.ts';
import { helpJson } from './ouro-ui/registry/ouro/ax/help.ts';
import { BASE_EXIT_CODES, defineExitCodes, FINDINGS_EXIT_CODE } from './ouro-ui/registry/ouro/ax/exit-codes.ts';
import actions from '../actions/generated/commands.json' with { type: 'json' };

const USAGE = `flow-review ${TOOL.version}: deterministic flow review

  flow-review run [globs...] [--out report] [--shard k/n] [--fail-on any|none|<checks>] [--only <checks>]
                  [--times flows/flow-review-times.json] [--workers n] [--cells <keys>] [--engine <engines>]
                  [--target <path|url>] [--target-version <v>] [--slack n] [--config <file>] [--headed]
                  [--evidence-max <bytes|KB|MB|none>] [--filmstrip] [--constrained <profile|off>] [--known-failing <file>]
      Runs flows (default flows/**/*.flow.{ts,json}). Writes report/report.json, findings.jsonl, evidence/,
      moments/, judge-packet-<rubric>.json and summary.md. Exit 1 when a check named by --fail-on fails.
      --target fills \${target} in app.start, app.cdpUrl, app.cli and argv (default FLOW_REVIEW_TARGET, then the
      flow's app.target) and is recorded in report.json's provenance with its sha256 or version. --slack scales every
      maxMs. Known defects (a step's or flow's known) are reported but never fail the run. No retries, ever.
      A flow without its own app takes its surface's app and vars from the nearest flow-review.config.json
      (or --config). A flow's own failOn, or its config's, takes the place of --fail-on for that flow.
      Each cell may take timeouts.cellMs (default 120000) once its app is up, and each step timeouts.stepMs (default
      60000), set in the flow or its config: a cell past its limit is stopped and becomes a timeout finding, and the
      run goes on. An act or scroll whose target isn't on the page fails sooner, once the page has settled for 5 s, and
      names the controls that are there.
      --cells keeps only cells whose key contains one of the comma-separated texts (390x844-light-rm, agent), for a
      quick local run. Every text must match a cell on the selected engines, and none may be empty, or the run
      exits 2 and lists the cells.
      --engine (or FLOW_REVIEW_ENGINE) names the browser engines every web flow runs on, as one more matrix dimension:
      ${ENGINES.join(', ')} (default chromium). webkit is Playwright's WebKit (what WKWebView and Safari run); msedge is
      the installed Microsoft Edge (what WebView2 runs). A cell's key ends @<engine> except on chromium. A flow's
      matrix.engines leaves engines out (cdp flows never run on webkit); report.json's engines lists what didn't run.
      --known-failing (default ${DEFAULT_KNOWN_FAILING} when it is there) lists cells that fail on an engine today,
      each with its issue and owner: their failures are reported as known and never fail the run. An unsharded run (and
      a merge) judges each listed case: one that passes, or no longer runs, is a failing known finding (advisory when
      the list's enforce is false), so its entry comes off.
      The browser is always headless. --headed (or PWDEBUG) shows it only where CI=true; anywhere else the run is
      refused (exit 2), so a local run never puts a window on your screen.
      --filmstrip opts web and CDP flows into fixed-interval frames during each declared transition, timed geometry
      samples, contact sheets and five deterministic motion checks. It adds time and uses the same evidence cap.
      Frame captures begin at flow steps, not app startup: web goto records navigation; CDP attaches after app readiness,
      so it cannot claim to record native boot. Browser windows opened by a step are named and sampled, but steps still
      act on the original page. A finite spinner observation reports only its measured window, never an infinite duration.
      Pictures: a run keeps failing finding crops, then judged moments and filmstrip frames/contact sheets, up to
      --evidence-max (default 1MB, or FLOW_REVIEW_EVIDENCE_MAX). A capped packet is explicitly incomplete; use
      --evidence-max none when a complete filmstrip packet is required.
      --constrained (or FLOW_REVIEW_CONSTRAINED=<profile>) slows every page through DevTools (CPU and network) and marks
      the report and summary as constrained; under flow-review constrain, pages are only network-slowed, as their
      processes are already throttled. Throttling pages' CPU keeps a core busy per page, so it runs only on a CI runner
      or a declared sandbox (FLOW_REVIEW_CONSTRAIN_SANDBOX=1), and is refused (exit 2) anywhere else.
  flow-review list [globs...] [--shard k/n] [--times file] [--engine <engines>]
      Prints the units and how shards split them, without running anything.
  flow-review merge [report dirs...] [--out report] [--flows <glob>...] [--engine <engines>] [--fail-on ...]
                    [--coverage gated|strict]
      Combines shard reports. With --flows, the units expected are the flows' cells on --engine (default: every engine
      a shard report ran; pass it, since an engine whose every shard was cancelled left no report to say so). A folder without a report (a cancelled shard) leaves its units missing. Exit 3 when a
      unit of --flows that fails on something (its failOn, else --fail-on) is missing or ran twice; a unit of an
      advisory flow (failing on none) that is missing, ran twice or timed out is a coverage finding instead.
      --coverage strict fails on every missing or duplicated unit.
  flow-review known-failing [--check <file>] [--base <file>] [--count]
      Checks a known-failing list ({ about, enforce?, entries: [{ case, legs, issue, owner, why, until? }] }; case is a
      flow file or <file>:<cell name>, legs are engines). With --base (the base branch's list), exit 1 when it grew: the
      list only shrinks. --count prints how many entries it has.
  flow-review times <report dirs...> [--out flows/flow-review-times.json]
      Records each unit's time from reports, to balance the next run's shards.
  flow-review moments [report dir] [--missing] [--json]
      Lists every empty, loading, error, first-run and success state the flows met, and whether each holds its
      Moment ([data-moment="<kind>"], or checks.moments.marker), with a stable moment-key for trackers.
  flow-review summary [report dir]
      Prints the markdown summary.
  flow-review judge --merge <rubric.json> [<rubric.json>...] [--report report]
      Validates judges' rubric answers and folds them into report.json. Exit 2 when one is invalid.
${PARITY_USAGE}
${CONSTRAIN_USAGE}
  flow-review schema [flow|report|finding|rubric|config|parity|parity-report|constrained]
      Prints a published JSON Schema.
  flow-review validate [globs...]
      Loads and validates flows. Here and in every command, each glob given must match a flow, or it exits 2 and
      lists the flows it found. A brace glob needs only one of its alternatives to match.

Lists: an empty or unknown part of --fail-on, --only or --engine exits 2 and lists the names there are.
An option that takes a value is given once, or it exits 2; only merge --flows repeats, once per glob.

Environment: FLOW_REVIEW_TARGET, FLOW_REVIEW_TARGET_VERSION, FLOW_REVIEW_ENGINE, FLOW_REVIEW_CHROMIUM (a Chromium executable), FLOW_REVIEW_CHANNEL (e.g. chrome),
FLOW_REVIEW_WEBKIT (a WebKit executable), FLOW_REVIEW_WORKERS,
FLOW_REVIEW_EVIDENCE_MAX, FLOW_REVIEW_CONSTRAINED.`;

const list = (s) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : undefined);

// The handlers of the commands the actions declare (actions/flow-review.actions.mts). Each takes the parsed options and
// positional words, and the engines and failOn the shared checks above worked out.
const handlers = {
  async run({ o, pos, engines, failOn }) {
    const report = await run({ globs: pos, out: o.out ?? 'report', config: o.config, shard: o.shard, failOn, only: list(o.only), times: o.times, workers: o.workers, cells: o.cells === undefined ? undefined : o.cells.split(',').map((x) => x.trim()), ...(engines ? { engines } : {}), knownFailing: o['known-failing'], target: o.target ?? (process.env.FLOW_REVIEW_TARGET || undefined), targetVersion: o['target-version'] ?? (process.env.FLOW_REVIEW_TARGET_VERSION || undefined), slack: o.slack ? Number(o.slack) : 1, headed: !!o.headed, filmstrip: !!o.filmstrip, ...(o['evidence-max'] !== undefined ? { evidenceMax: o['evidence-max'] } : {}), ...(o.constrained !== undefined ? { constrained: constrainedFromEnv()?.tree ? constrainedFromEnv() : constrainedFromEnv({ [CONSTRAINED_ENV]: o.constrained }) } : {}) });
    const s = report.summary;
    console.error(`flow-review: ${s.failures} failing of ${s.findings} findings, ${s.units} units, ${(report.ms / 1000).toFixed(1)} s -> ${o.out ?? 'report'}/summary.md`);
    return report.exitCode;
  },
  async list({ o, pos, engines }) {
    const units = unitsOf(withEngineCells(await loadFlows(pos), process.cwd(), o.config), engines);
    const tf = o.times ?? (fs.existsSync(DEFAULT_TIMES) ? DEFAULT_TIMES : null);
    const total = parseShard(o.shard ?? '1/1').total;
    const parts = partition(units.map((u) => u.key), readTimes(tf), total);
    const guard = exactlyOnce(units.map((u) => u.key), parts.map((p) => p.keys));
    parts.forEach((p, i) => console.log(`shard ${i + 1}/${total}: ${p.keys.length} units, ~${(p.ms / 1000).toFixed(0)} s\n  ${p.keys.join('\n  ')}`));
    if (guard.missing.length || guard.duplicated.length) { console.error('shards do not cover every unit exactly once', guard); return 3; }
    return 0;
  },
  async merge({ o, pos, engines, failOn }) {
    if (!pos.length && !o.flows) { console.error('merge needs report folders, or --flows to say which units were expected'); return 2; }
    const coverage = o.coverage ?? 'gated';
    if (!['gated', 'strict'].includes(coverage)) { console.error(`--coverage ${coverage} is not gated or strict`); return 2; }
    const report = await merge({ dirs: pos, out: o.out ?? 'report', failOn, globs: o.flows, config: o.config, engines, knownFailing: o['known-failing'], coverage });
    const c = report.coverage;
    console.error(`flow-review merge: ${report.summary.units} units from ${pos.length - c.missingReports.length} of ${pos.length} reports, ${report.summary.failures} failing; missing ${c.missing.length}, duplicated ${c.duplicated.length}, unexpected ${c.unexpected.length}, timed out ${c.timedOut.length}`);
    for (const k of c.failing) console.error(`  fails the merge: ${k}`);
    for (const k of c.advisory) console.error(`  advisory (a coverage finding): ${k}`);
    return report.exitCode;
  },
  async 'known-failing'({ o }) {
    const file = o.check ?? DEFAULT_KNOWN_FAILING;
    let list;
    let base = null;
    try {
      list = readKnownFailing(file);
      if (o.base) base = readKnownFailing(o.base, process.cwd(), { required: false });
    } catch (e) { console.error(e.message); return 1; }
    if (o.count) { console.log(list.entries.length); return 0; }
    const more = grown(list, base);
    if (more.length) { console.error(`${file} grew against ${o.base}: ${more.join(', ')}. The list only shrinks: fix the cell, or (for a new case) list it in the pull request that adds the case's flow.`); return 1; }
    console.error(`${file}: ${list.entries.length} entries, valid${base ? `, no larger than ${o.base}` : ''}`);
    return 0;
  },
  async times({ o, pos }) {
    process.stdout.write(times({ dirs: pos, out: o.out }));
    return 0;
  },
  async summary({ pos }) {
    const dir = pos[0] ?? 'report';
    process.stdout.write(markdown(JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8')), readFindings(dir)));
    return 0;
  },
  async judge({ o, pos }) {
    if (!o.merge || !pos.length) { console.error('usage: flow-review judge --merge <rubric.json>... [--report report]'); return 2; }
    const res = judgeMerge({ files: pos, report: o.report ?? 'report' });
    if (!res.ok) { console.error(`flow-review judge: not merged\n  ${res.problems.join('\n  ')}`); return 2; }
    console.error(`flow-review judge: ${res.judges} judges in report.json`);
    return 0;
  },
  async validate({ o, pos, engines }) {
    const loaded = withEngineCells(await loadFlows(pos), process.cwd(), o.config);
    for (const l of loaded) console.log(`ok ${l.file}: ${l.flow.name} (${l.flow.surface}, ${unitsOf([l], engines).length} units)`);
    return 0;
  },
};

// The exit codes the CLI gives: 1 is a failing check or a list that grew (the kit's "error" code, with this meaning), and
// 3 the kit's findings code, for a merge that is missing a unit.
const EXITS = defineExitCodes([
  BASE_EXIT_CODES[0],
  { ...BASE_EXIT_CODES[1], meaning: 'error: a check failed, or a known-failing list grew; the message says what to fix' },
  BASE_EXIT_CODES[2],
  FINDINGS_EXIT_CODE,
]);

// The commands the actions declare, built with the kit's defineCommand; the handlers above are their run.
export const cli = defineCli({
  name: 'flow-review',
  about: 'deterministic flow review',
  exits: EXITS,
  commands: actions.commands.map((def) => defineCommand({ ...def, run: () => 0 })),
});
const declared = new Map(cli.commands.map((c) => [c.name, c]));

// The options a declared command takes, from its generated flags, and `--engines`, the alias every command took. A
// flag may repeat where the list of flows is one.
function optionsOf(def) {
  const options = { engines: { type: 'string' } };
  for (const [name, spec] of Object.entries(def.flags ?? {})) {
    options[name] = spec.type === 'boolean' ? { type: 'boolean' } : { type: 'string', ...(name === 'flows' ? { multiple: true } : {}) };
  }
  return options;
}

// Not yet declared: moments, schema, parity and constrain keep their own flags.
const LEGACY_OPTIONS = { missing: { type: 'boolean' }, json: { type: 'boolean' }, config: { type: 'string' } };

export async function main(argv) {
  const [cmd, ...rest] = argv;
  if ((cmd === 'help' || cmd === '--help') && rest.includes('--json')) { console.log(JSON.stringify(helpJson(cli), null, 2)); return 0; }
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') { console.log(USAGE); return cmd ? 0 : 2; }
  if (cmd === '--version') { console.log(TOOL.version); return 0; }
  if (cmd === 'parity') return parityMain(rest);
  if (cmd === 'constrain') return constrainMain(rest);
  const def = declared.get(cmd);
  if (!def && cmd !== 'moments' && cmd !== 'schema') { console.error(`unknown command ${cmd}; run flow-review --help for the commands`); return 2; }
  const { values: o, positionals: pos } = parseOptions({
    args: rest,
    allowPositionals: true,
    options: def ? optionsOf(def) : LEGACY_OPTIONS,
  });
  if (o.engine !== undefined && o.engines !== undefined) { console.error('--engine and --engines are the same option; give only one of them'); return 2; }
  const known = new Set([...CHECKS.ui, ...CHECKS.agent, 'step', 'timeout']);
  const checks = `checks are ${[...known].join(', ')}`;
  // A blank FLOW_REVIEW_ENGINE is an unset one: the action passes its blank `engine` input that way.
  const engineEnv = cmd !== 'merge' && process.env.FLOW_REVIEW_ENGINE?.trim() ? process.env.FLOW_REVIEW_ENGINE : undefined;
  const engineList = o.engine ?? o.engines ?? engineEnv;
  const engineSource = o.engine !== undefined ? '--engine' : o.engines !== undefined ? '--engines' : 'FLOW_REVIEW_ENGINE';
  for (const [source, value, needs] of [
    ['--fail-on', o['fail-on'], `any, none or a check in every part; ${checks}`],
    ['--only', o.only, `a check in every part; ${checks}`],
    [engineSource, engineList, `an engine in every part; engines are ${ENGINES.join(', ')}`],
  ]) {
    if (value?.split(',').some((part) => !part.trim())) { console.error(`${source} ${JSON.stringify(value)} has an empty part: it needs ${needs}`); return 2; }
  }
  if (o.base !== undefined && !o.base.trim()) { console.error('--base is blank: name the list to compare with, or leave --base out'); return 2; }
  if (o.constrained !== undefined && !o.constrained.trim()) { console.error(`--constrained is blank: it needs off or a profile; profiles are ${Object.keys(PROFILES).join(', ')}`); return 2; }
  let engines;
  try {
    engines = engineList === undefined ? undefined : parseEngines(engineList);
  } catch (e) { console.error(e.message); return 2; }
  const failOn = o['fail-on'] ?? 'any';
  const unknown = [...(failOn === 'any' || failOn === 'none' ? [] : list(failOn) ?? []), ...(list(o.only) ?? [])].filter((c) => !known.has(c));
  if (unknown.length) { console.error(`unknown check ${unknown.join(', ')}; ${checks}`); return 2; }
  if (cmd === 'run' && !o.workers && process.env.FLOW_REVIEW_WORKERS && !/^[1-9]\d*$/.test(process.env.FLOW_REVIEW_WORKERS)) { console.error(`FLOW_REVIEW_WORKERS=${process.env.FLOW_REVIEW_WORKERS} is not a positive whole number`); return 2; }
  if (o.workers !== undefined && !/^[1-9]\d*$/.test(o.workers)) { console.error(`--workers ${o.workers} is not a positive whole number`); return 2; }
  if (def) return handlers[cmd]({ o, pos, engines, failOn });
  if (cmd === 'moments') {
    const dir = pos[0] ?? 'report';
    const list = momentInventory(JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8'))).filter((m) => !o.missing || !m.hasMoment);
    if (o.json) console.log(JSON.stringify(list, null, 1));
    else for (const m of list) console.log(`${m.hasMoment ? 'has    ' : 'MISSING'} ${m.kind.padEnd(9)} ${m.flow} · ${m.selector} · "${m.label}" (${m.steps.join(', ')}; ${m.cells.length} cells)  moment-key: ${m.key}`);
    return 0;
  }
  // schema, the one command left.
  const which = pos[0] ?? 'flow';
  if (!SCHEMAS[which]) { console.error(`no schema ${which}; one of ${Object.keys(SCHEMAS).join(', ')}`); return 2; }
  console.log(JSON.stringify(SCHEMAS[which], null, 2));
  return 0;
}
