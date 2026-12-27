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

const hr = () => Number(process.hrtime.bigint() / 1000n) / 1000;
for (const frames of [20, 40, 100]) for (const second of [A + 'raf', B + 'raf']) {
  const page = await launch({ bin, width: 400, height: 300, policy: 'advance' });
  const t0 = hr(), calls = [];
  const cdp = page.cdp;
  const log = async (tag) => { const v = await page.cdp('Emulation.setVirtualTimePolicy', { policy: 'pause' }); console.log('CASE', frames, second.slice(7, 12), tag, 'base', (v.virtualTimeTicksBase - t0).toFixed(1), 'real', (hr() - t0).toFixed(1), 'ticks', page.ticks ? (page.ticks() - t0).toFixed(1) : '', await page.eval(STATE)); };
  await log('launched');
  await page.goto(A + 'plain'); await log('first page');
  await page.settle(frames); await log('settled');
  await page.cdp('Page.navigate', { url: second }); await log('navigated');
  for (const i of [1, 2, 3, 20]) { await page.settle(i); await log(`+${i}`); }
  await page.click(50, 50);
  let first = -1; for (let i = 0; i < 150 && first < 0; i++) { await page.frame(); if ((await page.eval('window.an?.currentTime ?? 0')) > 0) first = i; }
  console.log('CASE', frames, second.slice(7, 12), 'moves at frame', first); await log('end');
  await page.close();
}
process.exit(0);
