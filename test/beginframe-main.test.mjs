// Needs chrome-headless-shell on Linux; set FLOW_REVIEW_HEADLESS_SHELL to its path, as CI does. Skipped otherwise.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import test from "node:test";
import { launch } from "../lib/beginframe-main.mjs";

const bin = process.env.FLOW_REVIEW_HEADLESS_SHELL;
const skip = !bin && "FLOW_REVIEW_HEADLESS_SHELL not set";

test("a 160 ms fade is about ten distinct frames", { skip }, async () => {
  const page = await launch({ bin, width: 400, height: 200 });
  try {
    const html = `<body style="margin:0;background:#fff"><div id=a style="width:400px;height:200px;background:#06c;opacity:0;transition:opacity 160ms linear"></div></body>`;
    await page.goto(`data:text/html,${encodeURIComponent(html)}`);
    await page.eval(`document.getElementById("a").offsetWidth; document.getElementById("a").style.opacity = 1; 0`);
    const hashes = new Set();
    await page.record(16, (bytes) => hashes.add(crypto.createHash("md5").update(bytes).digest("hex")));
    // ten steps through the fade, plus the start and the end state
    assert.ok(hashes.size >= 10 && hashes.size <= 12, `expected about 11 distinct frames, got ${hashes.size}`);
  } finally {
    await page.close();
  }
});

test("an animation a click starts moves on the next frame, however the page's clock got ahead of the frames", { skip }, async () => {
  // With a frame requested at all times, as a page that animates in script has, the animation takes its time from the frames alone.
  const html = `<button onclick="moving = this.animate([{ opacity: 0 }, { opacity: 1 }], 400)">Go</button><script>let moving; const loop = () => requestAnimationFrame(loop); loop()</script>`;
  const server = http.createServer((_, res) => res.setHeader("content-type", "text/html").end(html)).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  let page;
  const moves = async (when) => {
    await page.eval(`document.querySelector("button").click()`);
    const at = [];
    await page.record(5, async () => at.push(Math.round(await page.eval("moving.currentTime"))));
    assert.deepEqual(at, [0, 17, 33, 50, 67], when);
  };
  try {
    page = await launch({ bin, width: 400, height: 200, policy: "advance" });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await moves("on the first page");
    await page.cdp("Emulation.setVirtualTimePolicy", { policy: "advance", budget: 1000 });
    await new Promise((resolve) => setTimeout(resolve, 500));
    await moves("after a second without a frame");
    // Another site to Chrome, so another process, whose clock starts at the real time.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await page.goto(`http://localhost:${server.address().port}/`);
    await moves("on another site");
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await moves("back on the first site");
  } finally {
    await page?.close();
    server.close();
  }
});
