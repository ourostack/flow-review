// Runs one web or cdp unit: a flow's steps in one matrix cell, with checks at every capture, at tab traversals, at
// declared states and at the end.
import fs from 'node:fs';
import path from 'node:path';
import { checks, traverse, ensure, PAGE_SCRIPT } from './checks.mjs';
import { crop, moment, failureShot } from './evidence.mjs';
import { sampleChecks, startSampler } from './sample-checks.mjs';
import { analyzeFilmstrip, captureTransition, cropFilmstripFrame, DEFAULT_FILMSTRIP_INTERVAL_MS, DEFAULT_FILMSTRIP_OBSERVATION_MS, MAX_FILMSTRIP_WINDOW_MS } from './filmstrip.mjs';
import { constrainPage } from './constrain-cdp.mjs';
import { hereInstead, stirring } from './missing.mjs';
import { DEFAULT_ENGINE, keyFor, speaksCdp, tabKeyOf } from './engines.mjs';
import { actMs } from './constants.mjs';

// Timing checks first: the others (axe above all) run long tasks of their own in the page.
export const CAPTURE_CHECKS = ['errors', 'cls', 'jank', 'axe', 'contrast', 'targetSize', 'overflow', 'deadSpace', 'repetition', 'designSystem', 'proofNotice', 'paneSeparator', 'duoOverlap', 'duoReducedMotion', 'duoBytes'];
const EVIDENCE_PER_CHECK = 3;
const EVIDENCE_PER_UNIT = 40;
const FINDINGS_PER_CHECK = 25;
/** How long a page must go without stirring before a target that isn't on it counts as missing. */
const STILL_MS = 5000;
const POLL_MS = 250;

const TYPES = { '.json': 'application/json; charset=utf-8', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.txt': 'text/plain' };

export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') { re += '.*'; i++; if (glob[i + 1] === '/') { re += '/?'; i++; } }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export const routeMatches = (glob, url) => {
  const re = globToRegExp(glob);
  const u = new URL(url);
  return re.test(url) || re.test(`${u.origin}${u.pathname}`) || (glob.startsWith('/') && re.test(u.pathname));
};

export function resolveUrl(base, p) {
  if (/^[a-z]+:\/\//i.test(p)) return p;
  if (!base) throw new Error(`goto ${p} needs app.url`);
  const b = new URL(base);
  if (p.startsWith('/')) return `${b.origin}${b.pathname.replace(/\/$/, '')}${p}`;
  return new URL(p, b.href.endsWith('/') ? b.href : `${b.href}/`).href;
}

/** A target's locator: role and name first, then text, then CSS. Text and CSS matches count only when visible, unless
 * the step waits for something to go away. */
function locate(page, t, { visible = true } = {}) {
  let loc;
  if (t.role) loc = page.getByRole(t.role, t.name === undefined ? {} : { name: typeof t.name === 'object' ? new RegExp(t.name.regex, t.name.flags) : t.name, exact: t.exact });
  else if (t.text) loc = page.getByText(t.text, { exact: t.exact });
  else if (t.selector) loc = page.locator(t.selector);
  else return null;
  if (t.role && t.selector) loc = page.locator(t.selector).and(loc);
  if (visible && !t.role) loc = loc.filter({ visible: true });
  return t.nth !== undefined ? loc.nth(t.nth) : loc.first();
}

// Deterministic waits before anything is measured: fonts, the images on screen (a lazy one below the fold isn't waited
// for), running finite animations, then two frames, so no layout shift is pending. They run on the page, in one call,
// and report when on the page's clock they ended: a busy test process can learn of it hundreds of ms late, and the
// filmstrip's settle point is when the page settled, not when the process noticed (#606). A page that navigates while
// it settles is waited for again, once; null if that fails too.
export async function settle(page) {
  const onPage = () => page.evaluate(async () => {
    await document.fonts?.ready;
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const until = async (done) => {
      const end = performance.now() + 3000;
      while (!done() && performance.now() < end) await frame();
    };
    await until(() => [...document.images].every((i) => {
      if (i.complete || !i.getClientRects().length || !i.checkVisibility()) return true;
      // An unsized image on screen is 0x0 while it loads, and the likeliest to shift the layout: it is waited for.
      const r = i.getBoundingClientRect();
      return r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth;
    }));
    await until(() => document.getAnimations().every((a) => a.playState !== 'running' || !Number.isFinite(a.effect?.getComputedTiming().endTime ?? Infinity)));
    await frame();
    await frame();
    return { at: performance.now(), documentId: window.__fr?.doc ?? (window.__flowReviewDocument ??= Math.random().toString(36).slice(2)) };
  });
  return onPage().catch(() => onPage()).catch(() => null);
}

const stepKind = (s) => ['goto', 'act', 'waitFor', 'capture', 'tabTraverse', 'setTheme', 'resize', 'scroll'].find((k) => k in s);
/** A step's name: its id, its capture's moment, or its place (`3-act`; a step inside that hold, `3-act.1-waitFor`). */
export const stepId = (s, i, parent) => s.id ?? (s.capture ? s.capture.moment : `${parent ? `${parent}.` : ''}${i + 1}-${stepKind(s) ?? 'step'}`);
// A held step keeps something down while its own steps run: a key (hold) or the pointer (drag).
const isHold = (s) => s?.act?.verb === 'hold' || s?.act?.verb === 'drag';
const DRAG_STEPS = 8;

export async function captureCdpBoot({ cdpUrl, chromium, ready, outDir, intervalMs = DEFAULT_FILMSTRIP_INTERVAL_MS, observationMs = DEFAULT_FILMSTRIP_OBSERVATION_MS, maxWindowMs = MAX_FILMSTRIP_WINDOW_MS, signal }) {
  const startedAt = performance.now();
  const recordIncomplete = (reason) => {
    const record = {
      step: 'app-boot',
      observedAt: new Date().toISOString(),
      intervalMs,
      requestedObservationMs: observationMs,
      requestedPostSettleMs: observationMs,
      maxWindowMs,
      transitionWindowMs: 0,
      postSettleWindowMs: 0,
      observationWindowMs: 0,
      missedIntervals: 0,
      truncated: false,
      complete: false,
      errors: [reason],
      frames: [],
      settleGeometry: [],
      endpoints: [],
    };
    return { record, findings: analyzeFilmstrip(record, { intervalMs }) };
  };
  let browser;
  let page;
  let readyError;
  Promise.resolve(ready).catch((error) => { readyError = error; });
  const deadline = startedAt + maxWindowMs;
  while (!page && !signal?.aborted && performance.now() < deadline) {
    if (!browser && cdpUrl) {
      try { browser = await chromium.connectOverCDP(cdpUrl, { timeout: 500 }); } catch {}
    }
    for (const context of browser?.contexts() ?? []) {
      page = context.pages().find((candidate) => !candidate.isClosed());
      if (page) break;
    }
    if (page) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!page) {
    await browser?.close().catch(() => {});
    return recordIncomplete(signal?.aborted
      ? 'CDP boot capture was cancelled before an application page appeared'
      : cdpUrl
        ? `no application page appeared through ${cdpUrl} before boot capture ended`
        : 'CDP boot capture requires app.cdpUrl');
  }
  let alreadyLoadedAtFirstSample = false;
  const result = await captureTransition({
    page,
    browser,
    outDir,
    step: 'app-boot',
    intervalMs,
    observationMs,
    maxWindowMs,
    action: async () => {
      try {
        alreadyLoadedAtFirstSample = await page.evaluate(() => location.href !== 'about:blank' && document.readyState === 'complete');
      } catch {}
      if (readyError) throw readyError;
      return ready;
    },
  });
  result.record.bootAttachDelayMs = Math.max(0, Math.round(performance.now() - startedAt - result.record.observationWindowMs));
  if (alreadyLoadedAtFirstSample) {
    result.record.errors.push('the first application page was already loaded by the first sample; earlier native boot frames were not captured');
    result.record.complete = false;
  }
  if (result.record.errors.length) result.record.complete = false;
  result.findings = analyzeFilmstrip(result.record, { intervalMs: result.record.effectiveIntervalMs ?? intervalMs });
  await browser?.close().catch(() => {});
  return result;
}

const shown = (v) => (v && typeof v === 'object' && 'regex' in v ? `/${v.regex}/${v.flags ?? ''}` : JSON.stringify(v));
/** What a step works on, for a finding: its target's role, name, text and selector, or the URL it goes to. */
export function targetOf(s) {
  const t = s.act ?? s.waitFor ?? s.scroll?.target;
  if (t && typeof t === 'object') {
    const parts = [t.role && `role=${t.role}`, t.name !== undefined && `name=${shown(t.name)}`, t.text !== undefined && `text=${shown(t.text)}`, t.selector && `css=${t.selector}`, s.act?.key && `key=${s.act.key}`].filter(Boolean);
    const to = s.act?.to;
    if (parts.length && to && typeof to === 'object') {
      const dest = 'dx' in to || 'dy' in to ? `dx=${to.dx ?? 0} dy=${to.dy ?? 0}` : targetOf({ act: to });
      if (dest) parts.push(`to ${dest}${to.at ? ` at=${to.at}` : ''}`);
    }
    if (parts.length) return parts.join(' ');
  }
  if ('goto' in s) return `goto ${s.goto}`;
  return undefined;
}

/** How long a step may take: timeouts.stepMs, or a waitFor's own ms (or a hold's) and 5 s more when that is longer. */
const stepLimit = (s, stepMs, afterGoto) => Math.max(stepMs, typeof s.waitFor?.ms === 'number' ? s.waitFor.ms + 5000 : 0, actMs(s.act) ? actMs(s.act) + 5000 : 0, 'goto' in s && typeof afterGoto?.ms === 'number' ? afterGoto.ms + 35_000 : 0);

/** `work`, or a rejection once `ms` pass. The work keeps going and its own rejection is swallowed: the caller closes
 * the page under it. */
function within(work, ms, message) {
  let timer;
  work.catch(() => {});
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(message()), { late: ms })), ms); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/**
 * @param {{ unit, browser, cwd, outDir, only?: string[], emit: (f) => void, addMoment: (m) => void }} o
 */
export async function runWebUnit({ unit, engine = unit.cell?.engine ?? DEFAULT_ENGINE, browser, constrained = null, cwd, outDir, only, filmstrip = false, emit: emitOut, addMoment, addFilmstrip = () => {}, addState = () => {}, onBrowser = () => {}, chromium, signal }) {
  const { flow, file, cell } = unit;
  // WebKit has no DevTools protocol: under constrained mode its pages are slowed only by the process tree around the run.
  const constrainHere = constrained && speaksCdp(engine) ? constrained : null;
  // Once the cell is stopped at its time limit, what it was doing fails only because its page was closed under it.
  const emit = (f, counted) => (signal?.aborted ? undefined : emitOut(f, counted));
  const stepMs = flow.timeouts?.stepMs ?? 60_000;
  const dir = path.dirname(path.resolve(cwd, file));
  const cfg = flow.checks ?? {};
  const enabled = (name) => (!only || only.includes(name)) && (!cfg.only || cfg.only.includes(name)) && !(cfg.skip ?? []).includes(name);
  const filmstripEnabled = filmstrip && enabled('filmstrip');
  const opts = { tabKey: tabKeyOf(engine), thresholds: cfg.thresholds, designSystem: cfg.designSystem, proofNotice: cfg.proofNotice, paneSeparator: cfg.paneSeparator, sections: cfg.sections, ignore: cfg.ignore, duo: cfg.duo, focusGuards: cfg.focusGuards, popupLayers: cfg.popupLayers };
  const duo = { art: cfg.duo?.art ?? '[data-duo]', quiet: cfg.duo?.quiet ?? '[data-duo-quiet]', celebrate: cfg.duo?.celebrate ?? '[data-celebrate]' };
  const duoUrls = new Set();
  const duoRe = cfg.duo?.assets ? new RegExp(cfg.duo.assets) : null;
  const [w, h] = cell.viewport.split('x').map(Number);
  const base = flow.app?.url;
  const origin = base ? new URL(base).origin : null;
  let evidenceLeft = EVIDENCE_PER_UNIT;

  let context;
  let page;
  let cdpBrowser = null;
  // Stopping the cell closes its page (a cdp browser is only disconnected), which ends whatever it was waiting on. It
  // listens from the moment there is something to close, so a cell stuck in setup is stopped too.
  const stop = async () => { await (cdpBrowser ? cdpBrowser.close() : context?.close())?.catch(() => {}); };
  signal?.addEventListener('abort', stop, { once: true });
  try {
    if (flow.surface === 'cdp') {
      cdpBrowser = await chromium.connectOverCDP(flow.app.cdpUrl);
      if (signal?.aborted) throw new Error('stopped');
      onBrowser(cdpBrowser.version());
      context = cdpBrowser.contexts()[0] ?? (await cdpBrowser.newContext());
      page = context.pages()[0] ?? (await context.newPage());
      await page.setViewportSize({ width: w, height: h });
      await page.emulateMedia({ colorScheme: cell.theme, reducedMotion: cell.reducedMotion ? 'reduce' : 'no-preference' });
      await context.addInitScript(PAGE_SCRIPT);
      await ensure(page);
      if (constrainHere) await constrainPage(page, constrainHere);
    } else {
      context = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1, colorScheme: cell.theme, reducedMotion: cell.reducedMotion ? 'reduce' : 'no-preference' });
      if (signal?.aborted) throw new Error('stopped');
      await context.addInitScript(PAGE_SCRIPT);
      page = await context.newPage();
      if (constrainHere) await constrainPage(page, constrainHere);
    }
  } catch (e) {
    signal?.removeEventListener('abort', stop);
    await stop();
    throw e;
  }
  // Playwright gives up on an action after 30 s of its own; timeouts.stepMs is the limit here, and the step's own deadline
  // (within, below) comes first and says so.
  const actionMs = stepMs + 1000;
  context.setDefaultTimeout(actionMs);
  const mainPage = page;
  const pageForWindow = async (windowName, timeoutMs) => {
    if (windowName === 'main') return mainPage;
    const until = performance.now() + timeoutMs;
    while (performance.now() < until) {
      for (const candidate of context.pages()) {
        if (candidate.isClosed()) continue;
        if (await candidate.evaluate(() => window.name).catch(() => '') === windowName) return candidate;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`window ${JSON.stringify(windowName)} did not open within ${timeoutMs} ms`);
  };

  // Routes, most specific first: the current step's (that step only; a step run inside another, such as a hold's or a
  // theme's, adds its own on top), then the last goto's (in force until the next goto or the flow's end, so they answer
  // what the page asks for just after it loads), then the flow's fixtures. The first pattern that matches answers. Other
  // origins are aborted unless blockExternal is false. A step's route that no request matched before its routes ended
  // is an advisory unusedRoute finding: it never fails the run.
  const flowRoutes = flow.fixtures?.route ?? {};
  // A cdp flow without fixtures of its own installs no route handler, so its steps' routes are never in force.
  const routing = flow.surface !== 'cdp' || Object.keys(flowRoutes).length > 0;
  const scope = (step, routes, until) => ({ step, routes: routes ?? {}, until, used: new Set() });
  let gotoScope = scope(null, {});
  // The steps' routes by depth: [0] is the flow's current step, [1] a step it runs inside it, and so on.
  let stepScopes = [];
  let routesClosed = false;
  const endScope = (sc) => {
    if (routesClosed || !routing || !enabled('unusedRoute')) return;
    for (const glob of Object.keys(sc.routes)) {
      if (sc.used.has(glob)) continue;
      emit({ step: sc.step, check: 'unusedRoute', pass: false, advisory: true, measured: `no request matched ${glob}`, threshold: `a request matches the route before ${sc.until}`, label: `route ${glob} unused`, fix: `Remove the route ${glob}, or move it to the step whose request it answers (a goto's routes last until the next goto; another step's, for that step only).`, ms: 0 });
    }
  };
  // Ends the routes of the steps deeper than `depth`, when the steps run inside one are done.
  const endNested = (depth) => {
    for (const sc of stepScopes.splice(depth + 1)) endScope(sc);
  };
  const routesFor = (s, name, depth = 0) => {
    for (const sc of stepScopes.splice(depth)) endScope(sc);
    if ('goto' in s) {
      endScope(gotoScope);
      gotoScope = scope(name, s.route, 'the next goto or the end of the flow');
      stepScopes[depth] = scope(name, {});
    } else stepScopes[depth] = scope(name, s.route, 'its step ended');
  };
  const routeFor = (url) => {
    for (const sc of [...stepScopes].reverse().concat(gotoScope, { routes: flowRoutes })) {
      for (const glob of Object.keys(sc.routes)) if (routeMatches(glob, url)) return { fx: sc.routes[glob], hit: () => sc.used?.add(glob) };
    }
    return null;
  };
  const expectedFail = new Set();
  const aborted = new Set();
  const body = (fx) => {
    if (typeof fx === 'string') fx = { file: fx };
    if (fx.file) return { status: fx.status ?? 200, contentType: fx.contentType ?? TYPES[path.extname(fx.file)] ?? 'application/octet-stream', body: fs.readFileSync(path.resolve(dir, fx.file)) };
    if ('json' in fx) return { status: fx.status ?? 200, contentType: fx.contentType ?? 'application/json; charset=utf-8', body: JSON.stringify(fx.json) };
    return { status: fx.status ?? 200, contentType: fx.contentType ?? 'text/plain; charset=utf-8', body: fx.body ?? '' };
  };
  if (routing) {
    await context.route('**/*', async (route) => {
      const url = route.request().url();
      const match = /^https?:/.test(url) ? routeFor(url) : null;
      if (match) {
        match.hit();
        if (match.fx.abort) { expectedFail.add(url.split('?')[0]); return route.abort(); }
        const res = body(match.fx);
        if (res.status >= 400) expectedFail.add(url.split('?')[0]);
        return route.fulfill(res);
      }
      if (flow.app?.blockExternal !== false && origin && /^https?:/.test(url) && new URL(url).origin !== origin) { aborted.add(url.split('?')[0]); return route.abort(); }
      return route.fallback();
    });
  }

  const errors = [];
  // Playwright's WebKit puts a style sheet in the page for each screenshot, which a strict style-src refuses with a
  // console error; that error, while flow-review's own screenshot is being taken, isn't the page's. (Chromium's goes in
  // an isolated world, which the page's policy doesn't cover.) Console messages come in before the screenshot returns.
  const allow = (cfg.allowErrors ?? []).map((r) => new RegExp(r));
  const known = (url) => !!url && (expectedFail.has(url.split('?')[0]) || aborted.has(url.split('?')[0]));
  const shots = new WeakMap();
  // Each page's requests still under way. An event stream isn't one: it stays open however settled the page is.
  const underWay = new WeakMap();
  const monitoredPages = new WeakSet();
  // The engines run flow-review's own script in every frame, and a sandboxed srcdoc frame (a message body, say) refuses it
  // with this console error whether or not the page has a script of its own. The message names no source, so a sandboxed frame's own blocked inline script is hidden too: a sandboxed frame blocking a script isn't treated as a defect.
  const ownScript = (kind, text) => kind === 'console' && /^Blocked script execution in 'about:srcdoc' because the document's frame is sandboxed and the 'allow-scripts' permission is not set\.?$/.test(text);
  const ownShot = (target, kind, text) => engine === 'webkit' && (shots.get(target) ?? 0) > 0 && kind === 'console' && /^Refused to apply a stylesheet\b/.test(text);
  const note = (target, kind, text, url) => { if (!known(url) && !allow.some((r) => r.test(text)) && !ownShot(target, kind, text) && !ownScript(kind, text)) errors.push(`${kind}: ${text.slice(0, 300)}`); };
  const monitorPage = (target) => {
    if (monitoredPages.has(target)) return;
    monitoredPages.add(target);
    shots.set(target, 0);
    const asked = new Set();
    underWay.set(target, asked);
    target.on('request', (q) => { if (q.resourceType() !== 'eventsource') asked.add(q); });
    target.on('response', (a) => { if (/^text\/event-stream\b/.test(a.headers()['content-type'] ?? '')) asked.delete(a.request()); });
    for (const end of ['requestfinished', 'requestfailed']) target.on(end, (q) => asked.delete(q));
    const shoot = target.screenshot.bind(target);
    target.screenshot = async (...a) => {
      shots.set(target, shots.get(target) + 1);
      try { return await shoot(...a); } finally { shots.set(target, shots.get(target) - 1); }
    };
    target.on('pageerror', (e) => note(target, 'page error', e.message));
    target.on('console', (m) => { if (m.type() === 'error') note(target, 'console', m.text(), m.location()?.url); });
    target.on('response', (r) => { if (r.status() >= 400) note(target, `HTTP ${r.status()}`, r.url(), r.url()); });
    // A request the page itself gave up is not a failure: Chromium says ERR_ABORTED, WebKit "cancelled".
    target.on('requestfailed', (r) => {
      const failure = r.failure()?.errorText ?? '';
      if (!/ERR_ABORTED|^(Load request )?cancelled$/i.test(failure)) note(target, 'request failed', `${r.url()} ${failure}`, r.url());
    });
  };
  for (const existing of context.pages()) monitorPage(existing);
  context.on('page', monitorPage);

  let since = 0;
  let windows = [];
  let lastCheckpoint = null;
  let traversed = false;
  const now = () => page.evaluate(() => performance.now()).catch(() => 0);
  let transitionDepth = 0;
  const transition = async (stepName, fn) => {
    if (!filmstripEnabled || transitionDepth) return fn();
    transitionDepth++;
    const t0 = performance.now();
    try {
      const { record: strip, findings: detectorFindings, transitionError, transitionResult } = await captureTransition({
        page, browser: browser ?? cdpBrowser, outDir, step: stepName, action: fn,
        intervalMs: cfg.thresholds?.filmstripIntervalMs ?? DEFAULT_FILMSTRIP_INTERVAL_MS,
        observationMs: cfg.thresholds?.filmstripObservationMs ?? DEFAULT_FILMSTRIP_OBSERVATION_MS,
        maxWindowMs: cfg.thresholds?.filmstripMaxWindowMs ?? MAX_FILMSTRIP_WINDOW_MS,
      });
      addFilmstrip(strip);
      for (const f of detectorFindings) {
        const frame = strip.frames.find((x) => x.index === f.frame && x.windowName === f.window);
        if (!f.pass && frame?.image) {
          f.evidence = f.box
            ? await cropFilmstripFrame(browser ?? cdpBrowser, outDir, frame, f).catch(() => undefined)
            : undefined;
          f.evidence ??= frame.image;
        }
        delete f.box;
        delete f.lastVisibleAtMs;
      }
      await record(stepName, detectorFindings, t0, {});
      if (transitionError) throw transitionError;
      return transitionResult;
    } finally {
      transitionDepth--;
    }
  };
  const inMotion = async (fn, stepName = 'transition') => transition(stepName, async ({ settled } = {}) => {
    const from = await now();
    await fn();
    settled?.(page, await settle(page));
    windows.push([from, (await now()) + 50]);
  });

  // A fault still there at a later capture is the same fault: one finding, whose seenAt names every capture it was at.
  // The same page, check, element and measurement make it the same; two alike at one moment stay two.
  const faults = new Map();
  /** For a capture's failing finding: what an earlier capture said of the same fault ({ finding, steps }), if any, and
   * where to keep the finding that says it now. */
  const sameFault = (stepName, f, is, here) => {
    const key = JSON.stringify([page.url(), f.check, f.selector, f.label, is, f.measured, f.threshold]);
    const n = here.get(key) ?? 0;
    here.set(key, n + 1);
    if (!faults.has(key)) faults.set(key, []);
    const said = faults.get(key);
    const first = said[n]?.finding ? said[n] : null;
    if (first && !first.steps.includes(stepName)) first.steps.push(stepName);
    return { first, keep: (finding) => { said[n] = { finding, steps: first?.steps ?? [stepName] }; } };
  };
  // Each of these readings is something that happened in its own stretch of the flow, not something still on the page.
  const EVENTS = new Set(['errors', 'cls', 'jank']);

  const record = async (stepName, all, t0, perCheck, here) => {
    const ms = Math.round(performance.now() - t0);
    for (const f of all) {
      if (!f.pass && f.ref === undefined && f.axeTarget?.length === 1 && typeof f.axeTarget[0] === 'string') {
        f.ref = await page.evaluate((sel) => { const el = document.querySelector(sel); return el ? window.__fr.ref(el) : undefined; }, f.axeTarget[0]).catch(() => undefined);
      }
    }
    // Which element each is, however the page drew it: what it says and what it is for. One that says nothing (an input, an
    // icon) is only itself. One that can't be found again is never taken for another.
    const is = here ? await page.evaluate((refs) => refs.map((r) => (r === null ? null : window.__fr.identity(r))), all.map((f) => (f.pass ? null : f.ref ?? null))).catch(() => []) : [];
    // axe's own "N more" is the elements it counts.
    for (const [i, f] of all.entries()) {
      if (here && f.axeRest) is[i] = JSON.stringify(await page.evaluate((targets) => targets.map((t) => { const el = t.length === 1 && typeof t[0] === 'string' ? document.querySelector(t[0]) : null; return el && window.__fr.identity(window.__fr.ref(el)); }), f.axeRest).catch(() => `at ${stepName}`));
    }
    const whole = (f, i) => is[i] ?? (f.axeTarget || f.ref !== undefined ? `at ${stepName}` : '');
    const cropInto = async (f) => {
      if (f.ref !== undefined && evidenceLeft > 0 && (perCheck[f.check] = (perCheck[f.check] ?? 0) + 1) <= EVIDENCE_PER_CHECK) {
        f.evidence = await crop(page, browser ?? cdpBrowser, outDir, f);
        if (f.evidence) evidenceLeft--;
      }
    };
    // At most FINDINGS_PER_CHECK failures of a check at one moment, then one finding that counts the rest. A fault an
    // earlier capture said isn't among them.
    const list = [];
    const seen = {};
    const over = {};
    for (const [i, f] of all.entries()) {
      const same = here && !f.pass && !EVENTS.has(f.check) ? sameFault(stepName, f, whole(f, i), here) : null;
      const said = same?.first;
      const room = () => (seen[f.check] = (seen[f.check] ?? 0) + 1) <= FINDINGS_PER_CHECK;
      if (said && !(said.finding.more && room())) {
        const at = said.finding.seenAt ?? [said.finding.step];
        if (!at.includes(stepName)) said.finding.seenAt = [...at, stepName];
        // A crop it never got (it came after the few that are cropped) is taken now.
        if (!said.finding.evidence && !said.finding.more) {
          await cropInto(f);
          if (f.evidence) said.finding.evidence = f.evidence;
        }
      } else if (said || f.pass || room()) list.push({ f, same });
      else (over[f.check] ??= []).push(same);
    }
    for (const [check, rest] of Object.entries(over)) list.push({ f: { check, pass: false, measured: `${rest.length} more like these`, threshold: all.find((f) => f.check === check && !f.pass)?.threshold, label: `and ${rest.length} more`, more: rest.length }, rest });
    for (const { f, same, rest = [] } of list) {
      if (!f.pass) await cropInto(f);
      const { ref, offset, axeTarget, axeRest, ...clean } = f;
      // One that was only counted before is named now that there is room, and counted no longer.
      const said = same?.first;
      const finding = emit({ step: said?.steps[0] ?? stepName, ...(said?.steps.length > 1 ? { seenAt: [...said.steps] } : {}), ...clean, ms }, said?.finding);
      for (const s of [same, ...rest]) s?.keep(finding);
    }
  };

  // States on screen (empty, loading, error, first-run, success) and whether each holds its Moment: listed, not judged.
  const momentMarker = cfg.moments?.marker ?? '[data-moment="{kind}"]';
  const inventory = async (stepName, declared = []) => {
    try {
      const list = await page.evaluate((o) => window.__fr.states(o), { moment: momentMarker, declared, ignore: cfg.ignore });
      for (const st of list) addState({ step: stepName, kind: st.kind, selector: st.selector, label: st.label, how: st.how, hasMoment: st.hasMoment });
    } catch {}
  };

  const checkpoint = async (stepName, kinds, last = false) => {
    await inventory(stepName);
    const perCheck = {};
    const here = new Map();
    for (const k of kinds) {
      if (!enabled(k)) continue;
      const t0 = performance.now();
      let list;
      try {
        if (k === 'errors') {
          list = errors.length ? errors.splice(0).map((e) => ({ check: 'errors', pass: false, measured: e, threshold: 'no errors', fix: 'Fix the error, or list it in checks.allowErrors when it is expected.' })) : [{ check: 'errors', pass: true, measured: 'none', threshold: 'no errors' }];
        } else if (k === 'paneSeparator' && !cfg.paneSeparator) {
          continue;
        } else if (k === 'duoReducedMotion' && !cell.reducedMotion) {
          continue;
        } else if (k === 'duoBytes') {
          list = await checks.duoBytes(page, opts);
          for (const f of list) { for (const u of f.urls ?? []) duoUrls.add(u); delete f.urls; }
        } else if (k === 'cls' || k === 'jank') {
          if (k === 'jank' && last) windows.push(await page.evaluate(() => window.__fr.scrollProbe()));
          list = await checks[k](page, { ...opts, since, windows });
        } else list = await checks[k](page, opts);
      } catch (e) {
        list = [{ check: k, pass: false, measured: `check failed: ${String(e.message).split('\n')[0]}`, threshold: 'runs' }];
      }
      await record(stepName, list, t0, perCheck, here);
    }
    if (enabled('cls') || enabled('jank')) {
      since = await now();
      windows = [];
    }
    lastCheckpoint = stepName;
  };

  const doTraverse = async (stepName, o = {}) => {
    traversed = true;
    if (!enabled('keyboard') && !enabled('focusVisible')) return;
    const t0 = performance.now();
    let list;
    try {
      list = (await traverse(page, { ...opts, within: o.within, max: o.max })).filter((f) => enabled(f.check));
    } catch (e) {
      list = [{ check: 'keyboard', pass: false, measured: `check failed: ${String(e.message).split('\n')[0]}`, threshold: 'runs' }];
    }
    await record(stepName, list, t0, {});
  };

  // The target a step is waiting for, until it is there: what is missing when the step runs out of time.
  let seeking = null;
  /** The error for a target that isn't on the page, which says what is; null when it is there after all, or when the page
   * is too stuck to say. A step that runs out of time during the asking gets that answer: a stuck page is asked once. */
  let asking = null;
  const missing = (t, waited) => {
    if (asking?.t !== t) {
      asking = { t, answer: within((async () => {
        if (await locate(page, t).count()) return null;
        return new Error(await hereInstead(page, t, waited ? ` after ${waited}` : ''));
      })(), STILL_MS, () => 'the page did not answer').catch(() => null) };
    }
    return asking.answer;
  };
  /** Waits for what an act or a scroll works on. One that comes late is found for as long as the step may take, but once
   * the page has settled without it (nothing on it changes, no request is under way, nothing is busy) it isn't coming. */
  const present = async (t) => {
    seeking = t;
    const from = performance.now();
    const until = from + stepMs;
    // A request still open after 30 s, or half of a longer stepMs, is more likely a long poll than an answer the control
    // waits for.
    const waiting = () => underWay.get(page)?.size && performance.now() < from + Math.max(30_000, stepMs / 2) - STILL_MS;
    let last = null;
    for (let still = 0; still < STILL_MS && performance.now() < until; still += POLL_MS) {
      // A page that is closed, or moving to another, says why when the step acts on it.
      if (page.isClosed() || await locate(page, t).count().catch(() => 0)) { seeking = null; return; }
      const now = await page.evaluate(stirring).catch(() => null);
      if (!now || now.loading || now.state !== last || waiting()) still = -POLL_MS;
      last = now?.state;
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    const gone = await missing(t);
    if (gone) throw Object.assign(gone, { fix: 'Name a target that is on the page, or check the app. If it comes later than this, wait for it first with a waitFor step.' });
  };
  /** Waits until a target shows, for the time the flow gave it; one that isn't there then is named with what is. */
  const shows = async (loc, t, o) => {
    seeking = t;
    try {
      await loc.waitFor({ state: 'visible', ...o });
    } catch (e) {
      throw (await missing(t, `${o.timeout} ms`)) ?? e;
    }
    seeking = null;
  };

  const verify = async (ex) => {
    if (!ex) return;
    const t = 5000;
    if (ex.role) await shows(locate(page, { role: ex.role, name: ex.name }), { role: ex.role, name: ex.name }, { timeout: t });
    if (ex.text) await shows(page.getByText(ex.text).first(), { text: ex.text }, { timeout: t });
    if (ex.url && !page.url().includes(ex.url)) throw new Error(`expected the URL to contain ${ex.url}; it is ${page.url()}`);
    if (ex.focus) {
      const loc = locate(page, ex.focus);
      const ok = await loc.evaluate((el) => el === document.activeElement || el.contains(document.activeElement), null, { timeout: t }).catch(() => false);
      if (!ok) throw new Error(`expected focus on ${JSON.stringify(ex.focus)}; it is on ${await page.evaluate(() => window.__fr?.focusInfo()?.label ?? 'nothing')}`);
    }
    if (ex.count) {
      const n = await (ex.count.target.role ? page.getByRole(ex.count.target.role, ex.count.target.name ? { name: ex.count.target.name } : {}) : page.locator(ex.count.target.selector)).count();
      if ((ex.count.equals !== undefined && n !== ex.count.equals) || (ex.count.min !== undefined && n < ex.count.min) || (ex.count.max !== undefined && n > ex.count.max)) throw new Error(`expected count ${JSON.stringify(ex.count)}; found ${n}`);
    }
  };

  const setTheme = async (theme, depth = 0) => {
    const steps = flow.matrix?.themeVia === 'steps' ? flow.themeSteps?.[theme] : null;
    if (steps?.length) {
      for (const s of steps) await doStep(s, '(theme)', depth + 1);
      endNested(depth);
    } else await page.emulateMedia({ colorScheme: theme });
    await settle(page);
  };

  // Duo art that appears, animates or moves in the working path while the person acts there, including art that
  // mounts a little after the act settles (checks.duo.watchMs, default 300).
  const workingPath = async (stepName, before, during) => {
    const t0 = performance.now();
    await page.waitForTimeout(cfg.duo?.watchMs ?? 300);
    const after = await page.evaluate((art) => window.__fr.duoState(art), duo.art).catch(() => []);
    const wp = await page.evaluate(() => window.__fr.workingPath()).catch(() => null);
    const list = [];
    if (wp) {
      const was = new Map(before.map((b) => [`${b.doc}:${b.ref}`, b]));
      const mid = new Map(during.map((b) => [`${b.doc}:${b.ref}`, b]));
      for (const a of after) {
        const b = was.get(`${a.doc}:${a.ref}`);
        const inPath = await page.evaluate(([x, y]) => window.__fr.meets(x, y), [a.view, wp]);
        if (!a.visible || !inPath) continue;
        const why = !b?.visible ? 'appeared' : Math.abs(a.rect.x - b.rect.x) > 2 || Math.abs(a.rect.y - b.rect.y) > 2 || Math.abs(a.rect.w - b.rect.w) > 2 || Math.abs(a.rect.h - b.rect.h) > 2 ? 'moved' : mid.get(a.ref)?.running || a.running ? 'animated' : null;
        if (why) list.push({ check: 'duoOverlap', pass: false, measured: `duo art ${why} in the working path`, threshold: 'duo art stays out of the working path while the person acts', label: `duo art ${why} by ${wp.label}`, fix: `Keep the duo still and away from ${wp.label} and its form or dialog while the person acts; show it after, or elsewhere.`, ref: a.ref });
      }
    }
    if (list.length) await record(stepName, list, t0, {});
  };

  // Celebrations: each time one comes into view counts once.
  let celebrating = new Set();
  let celebrations = 0;
  const countCelebrations = async () => {
    const now = await page.evaluate((sel) => window.__fr.celebrations(sel).map((c) => ({ ...c, ref: `${window.__fr.doc}:${c.ref}` })), duo.celebrate).catch(() => []);
    const refs = new Set(now.map((c) => c.ref));
    for (const r of refs) if (!celebrating.has(r)) celebrations++;
    celebrating = refs;
  };

  // What a goto waits for after navigating (app.readyAfterGoto): the load event by default. networkidle is opt-in, since
  // it never comes while the page holds an event stream or socket open, and would cost its whole 3 s on every goto.
  const afterGoto = flow.app?.readyAfterGoto ?? 'load';
  const readyAfterGoto = async () => {
    if (afterGoto === 'networkidle') await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
    else if (afterGoto && typeof afterGoto === 'object') {
      const loc = locate(page, afterGoto);
      if (!loc) throw new Error(`app.readyAfterGoto ${JSON.stringify(afterGoto)} names no role, text or selector`);
      await shows(loc, afterGoto, { timeout: afterGoto.ms ?? 15_000 });
    }
  };

  // A held key: down on the target (focused first) when there is one, else on the page, for at least its ms.
  const keyDown = async (a) => {
    const loc = locate(page, a);
    if (loc) {
      await present(a);
      await loc.focus();
    }
    await inMotion(async () => {
      await page.keyboard.down(a.key);
      if (a.ms) await page.waitForTimeout(a.ms);
    }, a.stepName);
  };
  const keyUp = (a) => inMotion(() => page.keyboard.up(a.key), a.stepName);

  // A target's box, scrolled into view first; an error naming it when it isn't drawn.
  const boxOf = async (loc, what) => {
    await loc.scrollIntoViewIfNeeded();
    const box = await loc.boundingBox();
    if (!box) throw new Error(`${what} is not on screen`);
    return box;
  };
  // A drag: the pointer down at the target's center, then moved in `steps` to the other target (its top, center or
  // bottom, a fifth of its height in from that edge for top and bottom) or by dx and dy. It stays down until pointerUp.
  const pointerDown = async (a) => {
    const loc = locate(page, a);
    if (!loc) throw new Error('act drag needs a role, text or selector');
    if (!a.to || typeof a.to !== 'object') throw new Error('act drag needs to: a target, or dx and dy');
    await present(a);
    const from = await boxOf(loc, `drag target ${targetOf({ act: { ...a, to: undefined } })}`);
    const x = from.x + from.width / 2;
    const y = from.y + from.height / 2;
    await inMotion(async () => {
      await page.mouse.move(x, y);
      await page.mouse.down();
      let tx = x + (a.to.dx ?? 0);
      let ty = y + (a.to.dy ?? 0);
      if (!('dx' in a.to || 'dy' in a.to)) {
        const dest = locate(page, a.to);
        if (!dest) throw new Error('act drag to needs a role, text or selector, or dx and dy');
        // Measured once the pointer is down: a list can make room as its row lifts.
        await present(a.to);
        const box = await dest.boundingBox();
        if (!box) throw new Error(`drag destination ${targetOf({ act: a.to })} is not on screen`);
        tx = box.x + box.width / 2;
        ty = box.y + box.height * ({ top: 0.2, bottom: 0.8 }[a.to.at] ?? 0.5);
      }
      await page.mouse.move(tx, ty, { steps: a.steps ?? DRAG_STEPS });
    }, a.stepName);
  };
  const pointerUp = (a) => inMotion(() => page.mouse.up(), a.stepName);
  const press = (a) => (a.verb === 'drag' ? pointerDown(a) : keyDown(a));
  const release = (a) => (a.verb === 'drag' ? pointerUp(a) : keyUp(a));
  const letGo = (a) => (a.verb === 'drag' ? page.mouse.up() : page.keyboard.up(a.key));

  // Real wheel input, as a person's mouse or trackpad sends it: the pointer over the target (or the middle of the view),
  // then `times` notches of `wheel` px (+ is down), `intervalMs` apart. The page's own wheel listeners run, as they do for
  // the person, so a page that stalls on a wheel stalls here, on every engine.
  const wheel = async (sc) => {
    if (sc.target) await present(sc.target);
    const box = sc.target ? await locate(page, sc.target).boundingBox() : null;
    if (sc.target && !box) throw new Error(`scroll wheel target ${targetOf({ scroll: sc })} is not on screen`);
    const vp = page.viewportSize();
    await page.mouse.move(box ? box.x + box.width / 2 : vp.width / 2, box ? box.y + box.height / 2 : vp.height / 2);
    for (let i = 0; i < (sc.times ?? 10); i++) {
      await page.mouse.wheel(0, sc.wheel);
      await page.waitForTimeout(sc.intervalMs ?? 50);
    }
  };

  let themed = false;
  const doStep = async (s, name, depth = 0) => {
    routesFor(s, name, depth);
    if ('goto' in s) {
      await transition(name, async ({ settled } = {}) => {
        await page.goto(resolveUrl(base, s.goto), { waitUntil: afterGoto === 'domcontentloaded' ? 'domcontentloaded' : 'load', timeout: stepLimit(s, stepMs, afterGoto) + 1000 });
        await readyAfterGoto();
        const settledAt = await settle(page);
        since = 0;
        windows = [];
        // The theme's own steps change the page after this settle, so the step settles when they have.
        if (!themed && flow.matrix?.themeVia === 'steps') { themed = true; await setTheme(cell.theme, depth); } else settled?.(page, settledAt);
      });
    } else if (isHold(s)) {
      // A hold among theme or quiet steps: down, its steps, up, with nothing measured (the flow's own are run below).
      await transition(name, async () => {
        try {
          await press(s.act);
          for (const [j, d] of (s.act.during ?? []).entries()) await doStep(d, stepId(d, j, name), depth + 1);
          endNested(depth);
        } finally {
          await release(s.act).catch(() => {});
        }
      });
    } else if ('act' in s) {
      const a = s.act;
      const loc = locate(page, a);
      const watchDuo = enabled('duoOverlap');
      const before = watchDuo ? await page.evaluate((art) => window.__fr.duoState(art), duo.art).catch(() => []) : [];
      let during = [];
      await inMotion(async () => {
        if (loc) await present(a);
        if (a.verb === 'press') await (loc ? loc.press(keyFor(engine, a.key ?? 'Enter')) : page.keyboard.press(keyFor(engine, a.key ?? 'Enter')));
        else if (!loc) throw new Error(`act ${a.verb} needs a role, text or selector`);
        else if (a.verb === 'click') await loc.click();
        else if (a.verb === 'type') await loc.fill(a.text ?? '');
        else if (a.verb === 'hover') await loc.hover();
        else if (a.verb === 'focus') await loc.focus();
        else if (a.verb === 'contextmenu') await loc.click({ button: 'right' });
        else if (a.verb === 'longpress') {
          await loc.hover();
          await page.mouse.down();
          try {
            await page.waitForTimeout(actMs(a));
          } finally {
            await page.mouse.up();
          }
        }
        if (watchDuo) during = await page.evaluate((art) => window.__fr.duoState(art), duo.art).catch(() => []);
      }, name);
      if (watchDuo) await workingPath(name, before, during);
    } else if ('waitFor' in s) {
      const wf = s.waitFor;
      const loc = locate(page, wf, { visible: !['hidden', 'detached'].includes(wf.state) });
      const until = { state: wf.state ?? 'visible', timeout: wf.ms ?? 15_000 };
      if (loc) await (['visible', 'attached'].includes(until.state) ? shows(loc, wf, until) : loc.waitFor(until));
      else await page.waitForTimeout(wf.ms ?? 0);
      await settle(page);
    } else if ('setTheme' in s) await inMotion(() => setTheme(s.setTheme, depth), name);
    else if ('resize' in s) {
      const [rw, rh] = s.resize.split('x').map(Number);
      await inMotion(() => page.setViewportSize({ width: rw, height: rh }), name);
    } else if ('scroll' in s) {
      const sc = s.scroll;
      if (sc.wheel !== undefined) await inMotion(() => wheel(sc), name);
      else if (sc.target && sc.block) await inMotion(async () => { await present(sc.target); await locate(page, sc.target).evaluate((el, block) => el.scrollIntoView({ block, behavior: 'instant' }), sc.block); }, name);
      else if (sc.target) await inMotion(async () => { await present(sc.target); await locate(page, sc.target).scrollIntoViewIfNeeded(); }, name);
      else if (enabled('jank')) await transition(name, async () => {
        windows.push(await page.evaluate(() => window.__fr.scrollProbe()));
        await page.evaluate((to) => scrollTo({ top: to === 'bottom' ? document.documentElement.scrollHeight : 0, behavior: 'instant' }), sc.to);
      });
      else await transition(name, () => page.evaluate((to) => scrollTo({ top: to === 'bottom' ? document.documentElement.scrollHeight : 0, behavior: 'instant' }), sc.to));
    }
    await verify(s.expect);
  };

  // Quiet mode: the flow's own steps turn it on; then, on this page and after a reload, no duo is shown or fetched.
  const quietMode = async () => {
    const t0 = performance.now();
    const list = [];
    try {
      for (const s of cfg.duo.quietSteps) await doStep(s, 'quiet');
      const fetched = [];
      const onRequest = (r) => fetched.push(r.url());
      page.on('request', onRequest);
      await page.reload({ waitUntil: 'load' });
      await readyAfterGoto();
      // Quiet mode is about what the page fetches, so it waits for the network to go quiet whatever readyAfterGoto says.
      if (afterGoto !== 'networkidle') await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
      await settle(page);
      page.off('request', onRequest);
      const shown = await page.evaluate((o) => window.__fr.duoShown(o), { art: duo.art, quiet: duo.quiet });
      for (const el of shown) list.push({ check: 'quietMode', pass: false, measured: 'shown after quiet mode', threshold: 'hidden', selector: el.selector, label: `duo "${el.label}" still shown`, fix: 'Hide every [data-duo] and [data-duo-quiet] element while quiet mode is on, after a reload too.', ref: el.ref });
      const loaded = [...new Set(fetched.filter((u) => duoUrls.has(u) || (duoRe && duoRe.test(u))))];
      for (const u of loaded) list.push({ check: 'quietMode', pass: false, measured: `fetched ${u.split('/').pop()}`, threshold: 'no duo assets fetched', label: 'duo asset fetched in quiet mode', fix: `Don't fetch the duo's assets while quiet mode is on (${u}).` });
      if (!list.length) list.push({ check: 'quietMode', pass: true, measured: `nothing shown, nothing fetched (${duoUrls.size} duo assets known)`, threshold: 'hidden, not fetched' });
    } catch (e) {
      list.push({ check: 'quietMode', pass: false, measured: `quiet steps failed: ${String(e.message).split('\n')[0]}`, threshold: 'quiet mode turns on' });
    }
    await record('quiet', list, t0, {});
  };

  // One of the flow's steps and what is measured after it; false when it failed and the flow stops there. A hold takes
  // its own steps while the key is down (their captures measure the held page), lets the key go whatever they did, and
  // checks its expect once the key is up.
  const runStep = async (s, name, last, depth = 0) => {
    const target = targetOf(s);
    const st = performance.now();
    const limit = stepLimit(s, stepMs, flow.app?.readyAfterGoto);
    const late = (what, ms) => () => `${what} took over ${ms} ms (timeouts.stepMs)${target ? `: ${target}` : ''}`;
    const fail = async (e) => {
      const evidence = await failureShot(page, browser ?? cdpBrowser, outDir);
      emit({ step: name, check: 'step', pass: false, measured: String(e.message).split('\n')[0].slice(0, 300), threshold: 'step runs', ...(target ? { selector: target } : {}), evidence, fix: e.fix ?? 'The flow could not do this step: check the target names, or the app.', ms: Math.round(performance.now() - st) });
      await checkpoint(name, ['errors']);
    };
    unit.at = { step: name, target };
    seeking = asking = null;
    let stepSucceeded = true;
    try {
      if (s.window) page = await pageForWindow(s.window, limit);
      if (isHold(s)) {
        stepSucceeded = await transition(name, async () => {
          routesFor(s, name, depth);
          await within(press(s.act), limit, late('act', limit));
          let ok = true;
          for (const [j, d] of (s.act.during ?? []).entries()) {
            if (!(await runStep(d, stepId(d, j, name), false, depth + 1))) { ok = false; break; }
          }
          if (ok) endNested(depth);
          if (signal?.aborted) return false;
          await within((async () => {
            await release(s.act);
            if (ok) await verify(s.expect);
          })(), stepMs, late(s.act.verb === 'drag' ? 'letting the pointer go' : 'letting the key go', stepMs));
          return ok;
        });
      } else if (!('capture' in s) && !('tabTraverse' in s)) await within(doStep(s, name, depth), limit, late(stepKind(s), limit));
      else routesFor(s, name, depth);
    } catch (e) {
      if (signal?.aborted) return false;
      if (isHold(s)) await letGo(s.act).catch(() => {});
      // Out of time on a page that never settled, still without its target.
      await fail((e.late && seeking && await missing(seeking, `${e.late} ms (timeouts.stepMs)`)) || e);
      return false;
    }
    if (isHold(s)) {
      if (signal?.aborted) return false;
      if (!stepSucceeded) return false;
    }
    emit({ step: name, check: 'step', pass: true, measured: stepKind(s), threshold: 'step runs', ms: Math.round(performance.now() - st) });
    if (enabled('celebrationCap')) await countCelebrations();
    if ('act' in s && !(s.state && s.state !== 'normal')) await inventory(name);
    if (s.state && s.state !== 'normal') {
      const ct = performance.now();
      let list;
      try {
        // undefined: the step named no region (the state is the page's main); null: it named one that is not on screen.
        let regionRef;
        if (s.stateRegion) {
          const loc = locate(page, s.stateRegion);
          await loc.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
          regionRef = (await loc.isVisible().catch(() => false)) ? await loc.evaluate((el) => window.__fr.ref(el)) : null;
        }
        await inventory(name, [{ kind: s.state, regionRef }]);
        if (enabled('states')) {
          list = regionRef === null
            ? [{ check: 'states', pass: false, measured: `${JSON.stringify(s.stateRegion)} not shown`, threshold: 'the state is reachable', fix: `The ${s.state} state never showed its region.` }]
            : await checks.states(page, { ...opts, state: s.state, regionRef, region: s.stateRegion?.selector });
        }
      } catch (e) {
        if (enabled('states')) list = [{ check: 'states', pass: false, measured: String(e.message).split('\n')[0], threshold: 'reachable' }];
      }
      if (list) await record(name, list, ct, {});
    }
    if ('capture' in s) {
      await settle(page);
      const region = s.capture.region ? locate(page, s.capture.region) : null;
      try {
        addMoment({ step: name, moment: s.capture.moment, crop: await moment(page, browser ?? cdpBrowser, outDir, region) });
      } catch {}
      await checkpoint(name, CAPTURE_CHECKS, last);
    }
    if ('tabTraverse' in s) await doTraverse(name, s.tabTraverse === true ? {} : s.tabTraverse);
    return true;
  };

  const t0 = performance.now();
  try {
    for (const [i, s] of flow.steps.entries()) {
      const id = stepId(s, i);
      // Every frame of the whole step, its waiting included, so a skeleton that outlives the click is seen.
      const sampler = cfg.sampling && enabled('sampling') ? await startSampler(page, { region: cfg.sampling.region, skeleton: cfg.sampling.skeleton, boot: true }).catch(() => null) : null;
      const st = performance.now();
      const ok = await runStep(s, id, i === flow.steps.length - 1);
      if (sampler) await record(id, sampleChecks(await sampler.stop(), { reducedMotion: !!cell.reducedMotion, ...cfg.sampling }), st, {});
      if (!ok) return;
    }
    unit.at = { step: 'end' };
    if (lastCheckpoint !== stepId(flow.steps.at(-1), flow.steps.length - 1)) await checkpoint('end', CAPTURE_CHECKS, true);
    if (!traversed) await doTraverse('end');
    // The flow's end: what no request used is reported, and the routes stop (quiet mode's steps route only their own).
    endNested(-1);
    endScope(gotoScope);
    routesClosed = true;
    gotoScope = scope(null, {});
    if (enabled('celebrationCap')) {
      const max = cfg.thresholds?.celebrationMax ?? 1;
      emit({ step: 'end', check: 'celebrationCap', pass: celebrations <= max, measured: celebrations, threshold: max, fix: celebrations <= max ? undefined : `Celebrate at most ${max} time${max === 1 ? '' : 's'} in this flow (it celebrated ${celebrations}): keep the big moment for the big moment.`, ms: 0 });
    }
    if (enabled('quietMode') && cfg.duo?.quietSteps?.length) { unit.at = { step: 'quiet' }; await quietMode(); }
  } finally {
    signal?.removeEventListener('abort', stop);
    if (!signal?.aborted) unit.ms = Math.round(performance.now() - t0);
    await stop();
  }
}
