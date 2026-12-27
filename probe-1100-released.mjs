// Which page does each screencast picture show, and which page's geometry was it given?
import http from 'node:http';
import { chromium } from 'playwright';
import { launchBrowser } from './node_modules/@ourostack/flow-review/lib/browser.mjs';
import { launchOptionsFor } from './node_modules/@ourostack/flow-review/lib/engines.mjs';
import { PAGE_SCRIPT } from './node_modules/@ourostack/flow-review/lib/checks.mjs';
import { captureTransition } from './node_modules/@ourostack/flow-review/lib/filmstrip.mjs';

const html = (name, color, next) => `<!doctype html><html lang="en"><title>${name}</title><body style="margin:0;background:${color}"><main><h1 id="h">${name}</h1><a href="${next}">go</a></main><script>let n=0;const s=()=>{h.style.marginLeft=(n++%60)+'px';requestAnimationFrame(s)};s()</script></body></html>`;
const server = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(q.url.startsWith('/two') ? html('Two', 'rgb(0,0,255)', '/one') : html('One', 'rgb(255,0,0)', q.url.includes('cross') ? `http://localhost:${server.address().port}/two` : '/two')); }).listen(0);
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await launchBrowser(chromium, launchOptionsFor('chromium'));
const decoder = await browser.newPage();
const color = (data) => decoder.evaluate(async (data) => {
  const i = new Image(); i.src = `data:image/png;base64,${data}`; await i.decode();
  const c = document.createElement('canvas'); c.width = i.naturalWidth; c.height = i.naturalHeight;
  const x = c.getContext('2d'); x.drawImage(i, 0, 0);
  const [r, , b] = x.getImageData(c.width - 5, c.height - 5, 1, 1).data;
  return r > 200 && b < 80 ? 'One' : b > 200 && r < 80 ? 'Two' : 'blank';
}, data);
for (const mode of ['natural', 'cross', 'held']) {
  const totals = { runs: 0, frames: 0, wrong: 0, blank: 0, errors: {}, firstNewAfterPaint: 1e9, lastOldBeforePaint: 1e9 };
  for (let run = 0; run < (mode === 'held' ? 5 : 40); run++) {
    const context = await browser.newContext({ viewport: { width: 390, height: 240 } });
    await context.addInitScript(PAGE_SCRIPT);
    const page = await context.newPage();
    await page.goto(`${base}/one${mode === 'cross' ? '?cross' : ''}`);
    const pictures = new Map();
    const original = context.newCDPSession.bind(context);
    context.newCDPSession = async (target) => {
      const session = await original(target);
      const on = session.on.bind(session);
      session.on = (name, handler) => on(name, name !== 'Page.screencastFrame' ? handler : (event) => { pictures.set(event.metadata.timestamp, event.data); handler(event); });
      return session;
    };
    let hold = false;
    let release;
    const released = new Promise((r) => { release = r; });
    if (mode === 'held') {
      const evaluate = page.evaluate.bind(page);
      page.evaluate = (fn, arg) => (arg === 'drain' && hold ? released.then(() => evaluate(fn, arg)) : evaluate(fn, arg));
    }
    let paint;
    const { record } = await captureTransition({
      page, browser, outDir: '/tmp/p1100', step: 's', intervalMs: 100, observationMs: 200,
      action: async () => {
        await new Promise((r) => setTimeout(r, 150));
        hold = true;
        await page.click('a');
        await page.waitForURL('**/two');
        hold = false; release();
        await page.waitForTimeout(150);
        paint = await page.evaluate(() => { const n = performance.getEntriesByType('navigation')[0]; return { origin: performance.timeOrigin, now: Date.now() - performance.timeOrigin - performance.now(), fp: performance.getEntriesByType('paint').map((e) => [e.name, e.startTime]), start: n.responseStart, inter: n.domInteractive }; });
      },
    });
    const rows = [];
    for (const f of record.frames) rows.push({ at: Math.round((f.captureTimestamp * 1000 - paint.origin) * 10) / 10, shows: await color(pictures.get(f.captureTimestamp)), geometry: f.geometry?.elements.find((e) => /^(One|Two)$/.test(e.label ?? ''))?.label ?? null, page: f.pageTimeMs });
    const bad = rows.filter((x) => x.shows !== 'blank' && x.geometry !== x.shows);
    totals.runs++; totals.frames += rows.length; totals.wrong += bad.length; totals.blank += rows.filter((x) => x.shows === 'blank').length;
    for (const e of record.errors) { const k = e.replace(/frame \d+/, 'frame N'); totals.errors[k] = (totals.errors[k] ?? 0) + 1; }
    const fp = paint.fp[0]?.[1] ?? 0;
    for (const x of rows) { if (x.shows === 'Two') totals.firstNewAfterPaint = Math.min(totals.firstNewAfterPaint, x.at - fp); if (x.shows === 'One') totals.lastOldBeforePaint = Math.min(totals.lastOldBeforePaint, fp - x.at); }
    const turn = rows.findIndex((x) => x.shows === 'Two');
    if (bad.length || run < 3) console.log('P1100', mode, run, JSON.stringify({ paint, near: rows.slice(Math.max(0, turn - 4), turn + 3), bad }));
    await context.close();
  }
  console.log('P1100 TOTAL', mode, JSON.stringify(totals));
}
await browser.close(); server.close();
