import http from 'node:http';
import { launch } from '../lib/beginframe.mjs';
const bin = process.env.FLOW_REVIEW_HEADLESS_SHELL;
const page1 = (extra = '', handler = '') => `<!doctype html><body style="margin:0"><button id=b style="width:200px;height:100px">go</button><div id=a style="width:50px;height:50px;background:red"></div>
<script>const go=()=>{window.an=a.animate([{transform:'translateX(0)'},{transform:'translateX(300px)'}],{duration:400});};b.onclick=()=>{window.clicked=performance.now();${handler || 'go()'}};${extra}</script>`;
const pages = {
  plain: page1(),
  sse: page1(`const es=new EventSource('/events');es.onmessage=()=>{document.title=performance.now()}`),
  busy: page1(`const spin=(ms)=>{const e=Date.now();let i=0;while(i<3e6*ms/10)i++;};setInterval(()=>spin(30),50)`),
  busyclick: page1('', 'let i=0;while(i<3e8)i++;go()'),
  raf: page1(`const f=()=>{requestAnimationFrame(f)};f()`),
  loop: page1(`document.body.animate([{opacity:.9},{opacity:1}],{duration:1000,iterations:Infinity})`),
  vt: page1('', 'document.startViewTransition(()=>{go()})'),
  fetchclick: page1('', `fetch('/slow').then(go)`),
};
const server = http.createServer((q, s) => {
  const u = new URL(q.url, 'http://x');
  if (u.pathname === '/events') { s.setHeader('content-type', 'text/event-stream'); const t = setInterval(() => s.write('data: x\n\n'), 100); q.on('close', () => clearInterval(t)); return; }
  if (u.pathname === '/slow') return setTimeout(() => s.end('ok'), 100);
  s.setHeader('content-type', 'text/html'); s.end(pages[u.pathname.slice(1)] ?? '');
}).listen(0);
await new Promise((r) => server.once('listening', r));
const port = server.address().port;
const A = `http://127.0.0.1:${port}/`, B = `http://localhost:${port}/`;
const STATE = `JSON.stringify({now:+performance.now().toFixed(1),tl:+(document.timeline.currentTime??-1).toFixed(1),ct:window.an?+(+an.currentTime).toFixed(1):null,ps:window.an?.playState})`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cases = [
  ['plain', [A + 'plain'], 0], ['two navigations, same origin', [A + 'plain', A + 'raf'], 0], ['two navigations, other site', [A + 'plain', B + 'plain'], 0],
  ['three navigations', [A + 'plain', B + 'plain', A + 'loop'], 0],
  ['sse, 25 ms pause', [A + 'sse'], 25], ['busy', [A + 'busy'], 0], ['busy click', [A + 'busyclick'], 0], ['raf', [A + 'raf'], 25], ['loop', [A + 'loop'], 25],
  ['view transition', [A + 'vt'], 25], ['fetch then animate', [A + 'fetchclick'], 25], ['long settle', [A + 'plain'], 25, 300], ['idle 3 s before click', [A + 'plain'], 0, 0, 3000],
  ['goto after 200 frames', [A + 'plain', 'settle', A + 'raf'], 25], ['reload', [A + 'plain', 'reload'], 0],
];
for (const [name, urls, pause, settle = 0, idle = 0] of cases) {
  const page = await launch({ bin, width: 1440, height: 900, policy: 'advance' });
  const run = (async () => {
    for (const u of urls) {
      if (u === 'settle') await page.settle(200);
      else if (u === 'reload') { await page.cdp('Page.reload', {}); await page.settle(); }
      else await page.goto(u);
    }
    if (settle) await page.settle(settle);
    if (idle) await sleep(idle);
    const before = await page.eval(STATE);
    await page.click(50, 50);
    const seen = [];
    await page.record(70, async () => { seen.push(JSON.parse(await page.eval(STATE))); if (pause) await sleep(pause); });
    const made = seen.findIndex((s) => s.ct !== null), first = seen.findIndex((s) => s.ct > 0);
    console.log(`CASE ${name}: before ${before}; animation at frame ${made}, moves at frame ${first}; lag then ${JSON.stringify(seen[0])} last ${JSON.stringify(seen.at(-1))}`);
  })();
  try { await Promise.race([run, sleep(40000).then(() => { throw new Error('timed out'); })]); } catch (e) { console.log(`CASE ${name}: ERR ${e.message}`); }
  run.catch(() => {});
  await page.close();
}
process.exit(0);
