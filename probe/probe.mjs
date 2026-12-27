import http from 'node:http';
import { launch } from '../lib/beginframe.mjs';
const bin = process.env.FLOW_REVIEW_HEADLESS_SHELL;
const html = `<body style="margin:0"><button id=b style="width:200px;height:100px">go</button><div id=a style="width:50px;height:50px;background:red"></div>
<script>window.n=0;b.onclick=()=>{window.clicked=performance.now();window.an=a.animate([{transform:'translateX(0)'},{transform:'translateX(300px)'}],{duration:400});}</script>`;
const server = http.createServer((q, s) => setTimeout(() => { s.setHeader('content-type', 'text/html'); s.end(html); }, Number(new URL(q.url, 'http://x').searchParams.get('delay') ?? 0))).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}/`;
const STATE = `JSON.stringify({now:+performance.now().toFixed(1),tl:+document.timeline.currentTime.toFixed(1),ct:window.an?+(+an.currentTime).toFixed(1):null,st:window.an?.startTime,pend:window.an?.pending,ps:window.an?.playState})`;
for (const [policy, delay, url] of [['advance', 0, base], ['advance', 300, base], ['advance', 1000, base], ['pauseIfNetworkFetchesPending', 0, base], ['pauseIfNetworkFetchesPending', 300, base], ['pauseIfNetworkFetchesPending', 0, `data:text/html,${encodeURIComponent(html)}`]]) {
  for (const wait of [0, 1500]) {
    const page = await launch({ bin, width: 400, height: 300, policy });
    try {
      if (wait) await new Promise((r) => setTimeout(r, wait));
      await page.goto(url.startsWith('data:') ? url : `${url}?delay=${delay}`);
      console.log(`== ${policy} delay=${delay} wait=${wait} ${url.slice(0, 5)} before`, await page.eval(STATE));
      await page.click(50, 50);
      const seen = [];
      await page.record(60, async () => { seen.push(JSON.parse(await page.eval(STATE))); });
      const first = seen.findIndex((s) => s.ct > 0);
      console.log(`first motion at frame ${first}`, JSON.stringify(seen.slice(0, 3)), JSON.stringify(seen.slice(Math.max(0, first - 1), first + 2)));
    } catch (e) { console.log('ERR', e.message); } finally { await page.close(); }
  }
}
server.close();
