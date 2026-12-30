import os from 'node:os';
import * as playwright from 'playwright';
import { PAGE_SCRIPT } from '../lib/checks.mjs';
import { launchBrowser } from '../lib/browser.mjs';
import { parseEngines, browserTypeOf, launchOptionsFor } from '../lib/engines.mjs';

/** The engine these tests' pages run on: FLOW_REVIEW_ENGINE's first (CI runs the suite on chromium and on webkit). */
export const ENGINE = parseEngines(process.env.FLOW_REVIEW_ENGINE)[0];

let browser;
export async function launch() {
  browser ??= await launchBrowser(playwright[browserTypeOf(ENGINE)], launchOptionsFor(ENGINE));
  return browser;
}
export async function close() {
  await browser?.close();
  browser = undefined;
}

/** A page holding `body` (inside a minimal valid document unless it starts with <!doctype). */
export async function pageWith(body, { width = 800, height = 600, reducedMotion = 'reduce' } = {}) {
  const b = await launch();
  const ctx = await b.newContext({ viewport: { width, height }, deviceScaleFactor: 1, reducedMotion });
  await ctx.addInitScript(PAGE_SCRIPT);
  const page = await ctx.newPage();
  const html = body.trimStart().toLowerCase().startsWith('<!doctype') ? body : `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fixture</title></head><body>${body}</body></html>`;
  await page.setContent(html, { waitUntil: 'load' });
  return page;
}

export const failing = (findings) => findings.filter((f) => !f.pass);

/**
 * Runs a test's `body`, and says what it was waiting for if it runs out of time (#614): the step it was on, the calls to
 * its page still unanswered, and how long the slowest others took. Node's own message says only that it timed out.
 */
export async function sayWhatItWaitsFor(t, body) {
  const startedAt = performance.now();
  const since = (at) => `${Math.round(performance.now() - at)} ms`;
  const steps = [];
  const calls = [];
  // Node aborts every test's signal when it ends, not only one that ran out of time.
  let ended = false;
  t.signal.addEventListener('abort', () => {
    if (ended) return;
    const waiting = calls.filter((call) => call.ms === undefined).map((call) => `${call.name}, asked ${since(call.at)} ago`);
    const slowest = calls.filter((call) => call.ms !== undefined).sort((a, b) => b.ms - a.ms).slice(0, 5).map((call) => `${call.name} ${call.ms} ms`);
    console.error([`"${t.name}" ran out of time after ${since(startedAt)}, load average ${os.loadavg()[0].toFixed(1)} on ${os.availableParallelism()} cores`,
      `steps: ${steps.join(', ')}`, `unanswered: ${waiting.join('; ') || 'none'}`, `slowest answered: ${slowest.join('; ') || 'none'}`].join('\n  '));
  });
  const at = {
    step: (name) => steps.push(`${name} at ${since(startedAt)}`),
    watch: (page) => {
      for (const method of ['evaluate', 'screenshot']) {
        const original = page[method].bind(page);
        page[method] = async (...args) => {
          const call = { name: typeof args[1] === 'string' ? `${method} ${args[1]}` : method, at: performance.now() };
          calls.push(call);
          try { return await original(...args); } finally { call.ms = Math.round(performance.now() - call.at); }
        };
      }
    },
  };
  try { return await body(at); } finally { ended = true; }
}
