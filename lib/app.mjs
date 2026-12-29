// Starts a flow's app once per run and stops it at the end. `app.start` runs in a shell from the working directory (or
// app.cwd). The app is up when `app.ready` (default app.url) answers any HTTP status, or, with `ready: "stdout-json"`,
// when it prints a line holding a JSON object, whose fields become ${start.<field>} for the flow (ports it chose itself).
// `app.files` are written first; `app.guard` runs once it is up and must exit 0 (a check that it is the mock).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runCommand } from './agent.mjs';

const running = new Map();

// One app per start command, folder and environment: flows that deep-link into the same app share it. With
// `scope: "flow"`, each flow gets its own, started for it and stopped after it.
export const appKey = (app, cwd, unitKey) => JSON.stringify([app?.start ?? '', path.resolve(cwd, app?.cwd ?? '.'), app?.env ?? {}, app?.scope === 'flow' ? unitKey : null]);

async function answers(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2000), redirect: 'manual' });
    await res.body?.cancel().catch(() => {});
    return true;
  } catch {
    return false;
  }
}

const WRONG = /^(?:Caused by: |Exception in thread "[^"]*" |\[?fatal\]?:? )?(?:(?:[\w.$]*(?:Error|Exception)(?: \[\w+\])?|panic|fatal):|[\w.$]*(?:Error|Exception)$)|^thread '.*' (?:\(\d+\) )?panicked at /i;
const PLACE = /(?:[A-Za-z]:)?[\w./\\@+-]*\w\.[A-Za-z]\w*:\d+(?::\d+)?/;

/**
 * What the app's output says stopped it, in one line, since the finding it goes into holds little: the last line naming an
 * error (one logged earlier didn't stop it), and where it was if the output says; else its last lines, else npm's line.
 */
function why(out) {
  const raw = out.split('\n').filter((l) => l.trim() && !/^exit status \d+\s*$/.test(l));
  const lines = raw.map((l) => l.trim());
  // Node prints an error's own properties (`fatal: true`) and causes after it, indented.
  let at = raw.findLastIndex((l) => WRONG.test(l));
  if (at < 0) at = lines.findLastIndex((l) => WRONG.test(l));
  if (at < 0) {
    // npm only wraps what the app's script said, and first repeats its name and command (`> app@1.0.0 start`).
    const own = lines.filter((l) => !/^(?:npm |> )/.test(l));
    return own.length ? own.slice(-2).join(' ') : lines.find((l) => /^npm (?:error|ERR!) /.test(l)) ?? '';
  }
  // Rust says where first and what on the next line.
  const said = /^thread '/.test(lines[at]) ? `${lines[at]} ${lines[at + 1] ?? ''}`.trim() : lines[at];
  if (PLACE.test(said)) return said;
  // Node prints the place that threw, its source and a caret above the error; Python its frames; others put them below.
  const above = lines.slice(Math.max(0, at - 6), at).reverse();
  const python = above.map((l) => /^File "([^"<]+)", line (\d+)/.exec(l)).find(Boolean);
  const node = above.find((l) => /^(?:file:\/\/|\/|[A-Za-z]:\\).*:\d+$/.test(l));
  const below = lines.slice(at + 1).find((l) => /^(?:at |\S+\.go:\d)/.test(l) && !l.includes('node:') && PLACE.test(l));
  const place = python ? `${python[1]}:${python[2]}` : node ?? (below && PLACE.exec(below)[0]);
  return place ? `${said} (${place})` : said;
}

export async function waitReady(url, timeoutMs, child, log) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (child && child.exitCode !== null) throw new Error(`the app exited (${child.exitCode}) before ${url} answered: ${why(log())}`);
    if (await answers(url)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${url} did not answer within ${timeoutMs} ms${log ? `: ${why(log())}` : ''}`);
}

/** The first stdout line that is a JSON object, its string and number fields as start variables. */
function announced(child, timeoutMs, log) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`the app printed no JSON line within ${timeoutMs} ms: ${why(log())}`)), timeoutMs);
    const onData = (d) => {
      buf += d;
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        try {
          const v = JSON.parse(line);
          if (v && typeof v === 'object' && !Array.isArray(v)) {
            clearTimeout(timer);
            child.stdout.off('data', onData);
            return resolve(Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === 'string' || typeof x === 'number').map(([k, x]) => [k, String(x)])));
          }
        } catch {}
      }
    };
    child.stdout.on('data', onData);
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`the app exited (${code}) before it said where it listens: ${why(log())}`)); });
  });
}

/** ${start.<key>} placeholders filled from what the app announced. */
export function withStart(value, vars) {
  if (typeof value === 'string') return value.replace(/\$\{start\.(\w+)\}/g, (all, k) => vars[k] ?? all);
  if (Array.isArray(value)) return value.map((x) => withStart(x, vars));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, x]) => [k, withStart(x, vars)]));
  return value;
}

export function writeFiles(files, cwd) {
  for (const [file, content] of Object.entries(files ?? {})) {
    const abs = path.resolve(cwd, file);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content.base64 !== undefined ? Buffer.from(content.base64, 'base64') : content.text ?? '');
  }
}

/** Starts the app when it has a start command (once per distinct app); resolves to its start variables. */
export async function startApp(app, cwd, unitKey, { onSpawn } = {}) {
  writeFiles(app?.files, cwd);
  if (!app?.start) {
    if (app?.ready && app.ready !== 'stdout-json') await waitReady(app.ready, app.readyTimeoutMs ?? 60_000);
    return {};
  }
  const key = appKey(app, cwd, unitKey);
  if (!running.has(key)) {
    const entry = {};
    running.set(key, entry);
    entry.ready = launch(app, cwd, entry, onSpawn);
  }
  return running.get(key).ready;
}

async function launch(app, cwd, entry, onSpawn) {
  const json = app.ready === 'stdout-json';
  const probe = json ? null : app.ready ?? app.url;
  if (probe && (await answers(probe))) throw new Error(`${probe} already answers before app.start ran: another server holds the port. Stop it or give the flow another port.`);
  let out = '';
  // Variables the app hasn't announced yet mean nothing to the app itself.
  const env = Object.fromEntries(Object.entries(app.env ?? {}).filter(([, v]) => !String(v).includes('${start.')));
  const child = spawn(app.start, { shell: true, cwd: path.resolve(cwd, app.cwd ?? '.'), env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  const keep = (d) => { out = (out + d).slice(-20000); };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  Object.assign(entry, { child, log: () => out });
  const timeout = app.readyTimeoutMs ?? 60_000;
  const readiness = json ? announced(child, timeout, () => out)
    : probe ? waitReady(probe, timeout, child, () => out)
      : new Promise((r) => setTimeout(r, 1000));
  const startup = Promise.resolve().then(() => onSpawn?.({ child, ready: readiness }));
  const [readyVars] = await Promise.all([readiness, startup]);
  const vars = readyVars ?? {};
  if (app.guard) {
    const g = await runCommand(withStart(app.guard, vars), { cwd: path.resolve(cwd, app.cwd ?? '.'), timeoutMs: 30_000 });
    if (g.code !== 0) throw new Error(`app.guard refused the app (exit ${g.code}): ${(g.stderr || g.stdout).trim().slice(0, 500)}`);
  }
  return vars;
}

async function stop(child) {
  if (!child || child.exitCode !== null) return;
  try {
    // On Windows the app runs under a shell (cmd.exe): killing the shell leaves the app, which keeps the pipes open and
    // this process alive. taskkill /T ends the whole tree.
    if (process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM');
    else spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } catch {}
  await new Promise((r) => { const t = setTimeout(r, 3000); child.once('exit', () => { clearTimeout(t); r(); }); });
  if (child.exitCode === null) try { if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch {}
}

/** Stops a flow-scoped app once its flow is done. */
export async function stopFlowApp(app, cwd, unitKey) {
  if (app?.scope !== 'flow') return;
  const key = appKey(app, cwd, unitKey);
  const entry = running.get(key);
  running.delete(key);
  await stop(entry?.child);
}

/**
 * After a unit ran past its time limit: stops a shared app that no longer answers its ready URL, so the next unit starts
 * it afresh instead of hanging on it too. (A flow-scoped app stops after its flow anyway.)
 */
export async function stopStuckApp(app, cwd, unitKey) {
  if (!app?.start || app.scope === 'flow') return;
  const key = appKey(app, cwd, unitKey);
  const entry = running.get(key);
  const probe = app.ready === 'stdout-json' ? null : app.ready ?? app.url;
  if (!entry || !probe || (await answers(probe))) return;
  running.delete(key);
  await stop(entry.child);
}

export async function stopApps() {
  for (const { child } of running.values()) await stop(child);
  running.clear();
}
