// Deterministic 60 fps capture. Chrome's headless shell with BeginFrame control, driven over raw CDP:
// each call to frame() advances the page by exactly one 60 Hz frame on a virtual clock and returns its pixels,
// so the result does not depend on how loaded the machine is. Linux only: macOS lacks BeginFrameControl.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const FRAME_MS = 1000 / 60;

const FLAGS = [
  "--headless",
  "--enable-begin-frame-control",
  "--run-all-compositor-stages-before-draw",
  "--disable-new-content-rendering-timeout",
  "--disable-threaded-animation",
  "--disable-threaded-scrolling",
  "--disable-checker-imaging",
  "--disable-image-animation-resync",
  "--no-sandbox",
  "--hide-scrollbars",
];

/**
 * Start chrome-headless-shell and open one BeginFrame-controlled page.
 * `policy` is the virtual-time policy for each frame. The default waits for pending network fetches, which suits a page
 * that loads and stops. A page with a stream that never closes (server-sent events) never finishes that wait: use
 * "advance", and give the network real time between frames (a short real sleep after each frame()).
 * @param {{ bin: string, width?: number, height?: number, policy?: "pauseIfNetworkFetchesPending" | "advance" }} opts
 */
export async function launch({ bin, width = 1440, height = 900, policy = "pauseIfNetworkFetchesPending" }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-review-bf-"));
  const proc = spawn(bin, [...FLAGS, "--remote-debugging-port=0", `--user-data-dir=${dir}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  const dispose = () => {
    try { proc.kill(); } catch { /* already gone */ }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  try {
    return await start();
  } catch (error) {
    dispose();
    throw error;
  }

  async function start() {
  const wsUrl = await new Promise((resolve, reject) => {
    let seen = "";
    const timer = setTimeout(() => reject(new Error("chrome did not start")), 15000);
    proc.stderr.on("data", (d) => {
      seen += d;
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(seen);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    proc.once("exit", () => reject(new Error("chrome exited before it was ready")));
  });
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let id = 0;
  const pending = new Map();
  const events = new Map();
  const fail = (error) => {
    for (const [, rej] of pending.values()) rej(error);
    pending.clear();
    for (const [, rej] of events.values()) rej(error);
    events.clear();
  };
  ws.onclose = () => fail(new Error("the browser connection closed"));
  proc.once("exit", () => fail(new Error("chrome exited")));
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.method && events.has(d.method) && (!events.get(d.method)[2] || events.get(d.method)[2] === d.sessionId)) {
      events.get(d.method)[0](d.params);
      events.delete(d.method);
    }
    if (d.id && pending.has(d.id)) {
      const [res, rej] = pending.get(d.id);
      pending.delete(d.id);
      d.error ? rej(new Error(d.error.message)) : res(d.result);
    }
  };
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const i = ++id;
    pending.set(i, [res, rej]);
    try { ws.send(JSON.stringify({ id: i, method, params, sessionId })); } catch (error) { pending.delete(i); rej(error); }
  });
  const waitFor = (method, sessionId) => new Promise((res, rej) => events.set(method, [res, rej, sessionId]));

  const { targetId } = await send("Target.createTarget", { url: "about:blank", width, height, enableBeginFrameControl: true });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  // The page's own clock, which frameTimeTicks has to keep up with. It moves by the time each policy grants. It starts again, at
  // the real time, when a navigation gets a new process. While a page has a requestAnimationFrame pending, its document timeline
  // takes only the frames' time, so with frames behind this clock an animation stands at its start until they catch up.
  let base;
  let clock = 0;
  const cdp = async (method, params) => {
    const result = await send(method, params, sessionId);
    if (method === "Emulation.setVirtualTimePolicy") {
      if (result.virtualTimeTicksBase !== base) clock = base = result.virtualTimeTicksBase;
      clock += params.budget ?? 0;
    }
    return result;
  };
  await cdp("Page.enable");
  await cdp("Runtime.enable");
  await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await cdp("Emulation.setVirtualTimePolicy", { policy: "pause" });

  let ticks = 0;
  const page = {
    cdp,
    /**
     * Advance one frame and return its jpeg bytes. Three things make it deterministic:
     * 1. a virtual-time budget of one frame, so timers, animations and rAF move exactly 16.667 ms;
     * 2. a style flush (reading getAnimations), without which the screenshot shows the previous style state;
     * 3. beginFrame with the screenshot request, so the pixels come from this frame and not a later one.
     */
    async frame(quality = 80) {
      const expired = waitFor("Emulation.virtualTimeBudgetExpired", sessionId);
      await cdp("Emulation.setVirtualTimePolicy", { policy, budget: FRAME_MS });
      await expired;
      await cdp("Runtime.evaluate", { expression: "document.documentElement.getAnimations().length" });
      ticks = Math.max(ticks + FRAME_MS, clock - FRAME_MS);
      const r = await cdp("HeadlessExperimental.beginFrame", { frameTimeTicks: ticks, interval: FRAME_MS, screenshot: { format: "jpeg", quality } });
      return r.screenshotData ? Buffer.from(r.screenshotData, "base64") : null;
    },
    /** Run frames, calling onFrame(bytes, index) for each. Throws if a frame has no pixels, so a gap is never silent. */
    async record(count, onFrame) {
      for (let i = 0; i < count; i++) {
        const bytes = await page.frame();
        if (!bytes) throw new Error(`frame ${i} produced no screenshot`);
        await onFrame(bytes, i);
      }
      return count;
    },
    async eval(expression) {
      const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    },
    async settle(frames = 20) {
      for (let i = 0; i < frames; i++) { await page.frame(); await new Promise((r) => setTimeout(r, 25)); }
    },
    async goto(url) { await cdp("Page.navigate", { url }); await page.settle(); },
    async mouse(type, x, y, extra = {}) { await cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1, ...extra }); },
    async click(x, y) { await page.mouse("mouseMoved", x, y); await page.mouse("mousePressed", x, y); await page.mouse("mouseReleased", x, y); },
    async wheel(x, y, deltaY) { await cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY }); },
    async type(text) {
      for (const ch of text) {
        await cdp("Input.dispatchKeyEvent", { type: "keyDown", text: ch, key: ch });
        await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: ch });
      }
    },
    async key(key, code) {
      await cdp("Input.dispatchKeyEvent", { type: "keyDown", key, code: code || key, windowsVirtualKeyCode: key === "Enter" ? 13 : 0 });
      await cdp("Input.dispatchKeyEvent", { type: "keyUp", key, code: code || key });
    },
    /** Stop chrome, wait for it to exit, then remove its profile. */
    async close() {
      const exited = proc.exitCode === null ? new Promise((r) => proc.once("exit", r)) : Promise.resolve();
      try { ws.close(); } catch { /* already closed */ }
      proc.kill();
      await exited;
      dispose();
    },
  };
  return page;
  }
}
