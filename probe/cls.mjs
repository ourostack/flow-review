// The page as the cls test had it before #141 (a shift timed at 200 ms), and what the page had drawn before the shift.
import { launch, pageWith, failing, close, ENGINE } from '../test/helpers.mjs';
import { checks } from '../lib/index.mjs';
const n = Number(process.argv[2]);
await launch();
const late = '<main><p id="t">Top</p><p>Below</p><script>window.f=[];window.ev=[["parse",Math.round(performance.now()),innerWidth,innerHeight]];for(const n of ["resize","scroll","pointerdown","mousedown","keydown"])addEventListener(n,()=>ev.push([n,Math.round(performance.now()),innerWidth,innerHeight]),true);const each=(t)=>{f.push(performance.now());if(f.length<400)requestAnimationFrame(each)};requestAnimationFrame(each);setTimeout(() => { window.at=performance.now(); const d = document.createElement("div"); d.style.height = "300px"; d.textContent = "late"; document.querySelector("main").prepend(d); }, 200)</script></main>';
for (let k = 0; k < n; k++) {
  const page = await pageWith(late);
  await page.waitForTimeout(600);
  const all = await checks.cls(page);
  const r = await page.evaluate(() => ({ ev, before: f.filter((t) => t < at).map(Math.round), after: f.filter((t) => t > at).slice(0, 3).map(Math.round), at: Math.round(at) }));
  console.log('RESULT', ENGINE, failing(all).length ? 'found' : 'MISSED', JSON.stringify({ measured: all.map((x) => x.measured), ev: r.ev, n: r.before.length, first: r.before[0], last: r.before.at(-1), at: r.at, after: r.after }));
  await page.context().close();
}
await close();
