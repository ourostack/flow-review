// A fresh context and page, gone to at once, as a flow starts: is a shift on the page's third frame found?
import { launch, failing, close, ENGINE } from './test/helpers.mjs';
import { checks } from './lib/index.mjs';
import { PAGE_SCRIPT } from './lib/checks.mjs';
import http from 'node:http';
const html = `<!doctype html><html lang="en"><head><title>Opened</title><script>window.ev=[];for(const n of ["resize","scroll"])addEventListener(n,()=>ev.push([n,Math.round(performance.now()),innerWidth,innerHeight]),true);ev.push(["parse",Math.round(performance.now()),innerWidth,innerHeight])</script></head><body><main><p>Top</p><p>Below</p></main><script>let n = 0; const each = () => { if (++n < 3) { requestAnimationFrame(each); return; } window.shiftedAt = performance.now(); const d = document.createElement("div"); d.style.height = "300px"; d.textContent = "late"; document.querySelector("main").prepend(d); }; requestAnimationFrame(each);</script></body></html>`;
const s = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(html); }).listen(0, '127.0.0.1');
await new Promise((r) => s.on('listening', r));
const b = await launch();
for (let k = 0; k < Number(process.argv[2]); k++) {
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.addInitScript(PAGE_SCRIPT);
  const page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${s.address().port}/`);
  await page.waitForFunction(() => window.shiftedAt !== undefined);
  await page.waitForTimeout(300);
  const all = await checks.cls(page);
  const ev = await page.evaluate(() => [...window.ev, ['shift', Math.round(window.shiftedAt)]]);
  console.log('RESULT', process.argv[3], ENGINE, failing(all).length ? 'found' : 'MISSED', JSON.stringify(ev));
  await ctx.close();
}
await close(); s.close();
