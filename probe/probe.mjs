import http from 'node:http';
const html = `<body style="margin:0"><button style="width:200px;height:100px" onclick="moving = this.animate([{ opacity: 0 }, { opacity: 1 }], 400)">Go</button><script>let moving</script>`;
const server = http.createServer((_, res) => res.setHeader('content-type', 'text/html').end(html)).listen(0);
await new Promise((r) => server.once('listening', r));
const port = server.address().port, bin = process.env.FLOW_REVIEW_HEADLESS_SHELL;
const hr = () => Number(process.hrtime.bigint() / 1000n) / 1000;
for (const lib of ['beginframe-main', 'beginframe']) for (const [name, settle, click, policy] of [['eval click', 40, 'eval', 'advance'], ['eval click, no settle', 0, 'eval', 'advance'], ['no click', 40, 'none', 'advance'], ['mouse click', 40, 'mouse', 'advance'], ['eval click, default policy', 40, 'eval', undefined], ['eval click again', 40, 'eval', 'advance'], ['eval click again', 40, 'eval', 'advance']]) {
  const { launch } = await import(`../lib/${lib}.mjs`);
  const page = await launch({ bin, width: 400, height: 200, ...(policy ? { policy } : {}) });
  const t0 = hr();
  for (const host of ['127.0.0.1', 'localhost', '127.0.0.1', 'localhost']) {
    const real = hr() - t0;
    await page.goto(`http://${host}:${port}/`);
    if (settle) await page.settle(settle);
    const c0 = hr();
    if (click === 'eval') await page.eval('document.querySelector("button").click();0'); else if (click === 'mouse') await page.click(50, 50);
    const took = hr() - c0, at = [];
    if (click !== 'none') await page.record(5, async () => at.push(Math.round(await page.eval('moving.currentTime'))));
    const state = await page.eval('[performance.now(),document.timeline.currentTime].map(Math.round).join("/")');
    const { virtualTimeTicksBase } = await page.cdp('Emulation.setVirtualTimePolicy', { policy: 'pause' });
    console.log(`CASE ${lib} ${name} ${host}: left at ${Math.round(real)}, base ${Math.round(virtualTimeTicksBase - t0)}, now/timeline ${state}, animation ${at}, click took ${Math.round(took)}`);
  }
  await page.close();
}
process.exit(0);
