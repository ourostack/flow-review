// Needs chrome-headless-shell on Linux; set FLOW_REVIEW_HEADLESS_SHELL to its path, as CI does. Skipped otherwise.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import test from "node:test";
import { launch } from "../lib/beginframe.mjs";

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

test("an animation a click starts moves on the next frame, whichever process the page gets", { skip }, async () => {
  // With a frame requested at all times, as a page that animates in script has, the animation takes its time from the frames alone.
  const html = `<button onclick="moving = this.animate([{ opacity: 0 }, { opacity: 1 }], 400)">Go</button><script>let moving; const loop = () => requestAnimationFrame(loop); loop()</script>`;
  const server = http.createServer((req, res) => {
    if (req.url === "/isolated") res.setHeader("cross-origin-opener-policy", "same-origin").setHeader("cross-origin-embedder-policy", "require-corp");
    res.setHeader("content-type", "text/html").end(html);
  }).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address();
  // An isolated page gets a new process, and so does another site: to Chrome, 127.0.0.1 and localhost are two.
  const visits = [[`http://127.0.0.1:${port}/isolated`], [`http://127.0.0.1:${port}/`, `http://localhost:${port}/`, `http://127.0.0.1:${port}/`]];
  try {
    for (const urls of visits) {
      const page = await launch({ bin, width: 400, height: 200, policy: "advance" });
      try {
        for (const url of urls) {
          // Real time without frames puts the frames behind the clock a new process starts with.
          await new Promise((resolve) => setTimeout(resolve, 1500));
          await page.goto(url);
          await page.eval(`document.querySelector("button").click()`);
          const at = [];
          await page.record(5, async () => at.push(await page.eval("moving.currentTime")));
          // Within 1 ms of the frames: the start can fall a fraction of a millisecond before the first of them.
          assert.ok(at.every((t, i) => Math.abs(t - (i * 1000) / 60) < 1), `${url}: ${at} ms, not 16.7 ms a frame from 0`);
        }
      } finally {
        await page.close();
      }
    }
  } finally {
    server.close();
  }
});
