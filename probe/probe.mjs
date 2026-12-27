import http from 'node:http';
const html = `<button onclick="moving = this.animate([{ opacity: 0 }, { opacity: 1 }], 400)">Go</button><script>let moving; const loop = () => requestAnimationFrame(loop); loop()</script>`;
const server = http.createServer((q, res) => { if (q.url.includes('coop')) { res.setHeader('cross-origin-opener-policy', 'same-origin'); res.setHeader('cross-origin-embedder-policy', 'require-corp'); } res.setHeader('content-type', 'text/html').end(html); }).listen(0);
await new Promise((r) => server.once('listening', r));
const port = server.address().port, bin = process.env.FLOW_REVIEW_HEADLESS_SHELL;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (const lib of ['beginframe-main', 'beginframe']) for (const [name, path, wait, budget] of [['first page', '', 0, 0], ['first page, 1 s after launch', '', 1000, 0], ['first page, isolated', 'coop', 0, 0], ['first page, isolated, 1 s after launch', 'coop', 1000, 0], ['500 ms granted without a frame', '', 0, 500], ['1000 ms granted without a frame', '', 0, 1000]]) {
  const { launch } = await import(`../lib/${lib}.mjs`);
  const page = await launch({ bin, width: 400, height: 200, policy: 'advance' });
  await sleep(wait);
  await page.goto(`http://127.0.0.1:${port}/${path}`);
  if (budget) { await page.cdp('Emulation.setVirtualTimePolicy', { policy: 'advance', budget }); await sleep(500); }
  await page.eval('document.querySelector("button").click()');
  let first = -1; for (let i = 0; i < 150 && first < 0; i++) { await page.frame(); if ((await page.eval('moving.currentTime')) > 0) first = i; }
  console.log(`CASE ${lib} ${name}: moves at frame ${first}`);
  await page.close();
}
process.exit(0);
