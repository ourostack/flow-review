// Needs chrome-headless-shell on Linux; set FLOW_REVIEW_HEADLESS_SHELL to its path. Skipped otherwise.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { launch } from "../lib/beginframe.mjs";

const bin = process.env.FLOW_REVIEW_HEADLESS_SHELL;

test("a 160 ms fade is about ten distinct frames, however loaded the machine is", { skip: !bin && "FLOW_REVIEW_HEADLESS_SHELL not set" }, async () => {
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
    page.close();
  }
});
