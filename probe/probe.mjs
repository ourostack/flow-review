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
  iframe: page1().replace('</button>','</button><iframe src="'+'/raf'+'"></iframe>'),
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
const advance = (ms) => async (page) => { const done = new Promise((r) => { const t = setInterval(async () => { if ((await page.eval('performance.now()')) >= page.goal - 1) { clearInterval(t); r(); } }, 50); }); page.goal = (await page.eval('performance.now()')) + ms; await page.cdp('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: ms }); await done; };
const cases = [
  ['virtual clock moved 500 ms without a frame', [A + 'plain'], advance(500)],
  ['virtual clock moved 500 ms, then 5 frames', [A + 'plain'], async (page) => { await advance(500)(page); await page.settle(5); }],
  ['virtual clock moved 500 ms before goto', ['before', A + 'plain']],
  ['idle 3 s', [A + 'plain'], () => sleep(3000)],
  ['idle 3 s, sse', [A + 'sse'], () => sleep(3000)],
  ['screenshot before click', [A + 'plain'], (page) => Promise.race([page.cdp('Page.captureScreenshot', {}).catch((e) => console.log(e.message)), sleep(3000)])],
  ['goto after 100 frames', [A + 'plain', 'settle', A + 'raf']],
  ['goto other site after 100 frames', [A + 'plain', 'settle', B + 'raf']],
  ['reload', [A + 'plain', 'reload']],
  ['second click', [A + 'plain'], async (page) => { await page.click(50, 50); await page.settle(40); await page.eval('window.an=undefined;0'); }],
  ['resize before click', [A + 'plain'], (page) => page.cdp('Emulation.setDeviceMetricsOverride', { width: 500, height: 400, deviceScaleFactor: 1, mobile: false })],
  ['iframe', [A + 'iframe']],
];
for (const [name, urls, prep] of cases) {
  const page = await launch({ bin, width: 400, height: 300, policy: 'advance' });
  const run = (async () => {
    for (const u of urls) {
      if (u === 'settle') await page.settle(100);
      else if (u === 'before') await advance(500)(page);
      else if (u === 'reload') { await page.cdp('Page.reload', {}); await page.settle(); }
      else await page.goto(u);
    }
    if (prep) await prep(page);
    const before = await page.eval(STATE);
    await page.click(50, 50);
    const seen = [];
    await page.record(45, async () => { seen.push(JSON.parse(await page.eval(STATE))); });
    const made = seen.findIndex((s) => s.ct !== null), first = seen.findIndex((s) => s.ct > 0);
    console.log(`CASE ${name}: before ${before}; animation at frame ${made}, moves at frame ${first}; ${JSON.stringify([seen[0], seen[1], seen[Math.max(first, 0)], seen.at(-1)])}`);
  })();
  try { await Promise.race([run, sleep(40000).then(() => { throw new Error('timed out'); })]); } catch (e) { console.log(`CASE ${name}: ERR ${e.message}`); }
  run.catch(() => {});
  await page.close();
}
process.exit(0);
