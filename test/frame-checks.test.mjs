import assert from "node:assert/strict";
import test from "node:test";
import jpeg from "jpeg-js";
import { blankRuns, regionBlank, decodeFrame } from "../lib/frame-checks.mjs";

const W = 200, H = 100;
// A 200x100 frame: a rail on the left 40 px, the pane to its right, either filled with content or plain.
function frame(paneFilled, { spinner = false } = {}) {
  const data = Buffer.alloc(W * H * 4, 255);
  for (let y = 0; y < H; y++) for (let x = 0; x < 40; x++) data.fill(60, (y * W + x) * 4, (y * W + x) * 4 + 3);
  if (paneFilled) {
    for (let y = 0; y < H; y++) for (let x = 40; x < W; x++) {
      const v = ((x >> 3) + (y >> 3)) % 2 ? 30 : 200;
      data.fill(v, (y * W + x) * 4, (y * W + x) * 4 + 3);
    }
  }
  if (spinner) for (let y = 48; y < 52; y++) for (let x = 118; x < 122; x++) data.fill(0, (y * W + x) * 4, (y * W + x) * 4 + 3);
  return jpeg.encode({ data, width: W, height: H }, 90).data;
}
const pane = { x: 40, y: 0, width: 160, height: 100 };

test("a plain pane is blank, a filled one is not, whatever the background colour", () => {
  assert.equal(regionBlank(decodeFrame(frame(false)), pane).blank, true);
  assert.equal(regionBlank(decodeFrame(frame(true)), pane).blank, false);
  assert.equal(regionBlank(decodeFrame(frame(false, { spinner: true })), pane).blank, true, "a lone spinner leaves the pane blank");
});

test("a flash of blank between two filled frames is reported with its frame range", () => {
  const frames = [frame(true), frame(true), frame(false), frame(false), frame(false), frame(true)];
  assert.deepEqual(blankRuns(frames, pane).map(({ start, end, frames: n, ms, open }) => ({ start, end, n, ms, open })), [{ start: 2, end: 4, n: 3, ms: 50, open: undefined }]);
});

test("one blank frame is below the run length, and a run at the edge says it is open", () => {
  assert.deepEqual(blankRuns([frame(true), frame(false), frame(true)], pane), []);
  const runs = blankRuns([frame(false), frame(false), frame(true)], pane);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].open, "start");
});

test("a rectangle outside the frame is refused", () => {
  assert.throws(() => regionBlank(decodeFrame(frame(true)), { x: 500, y: 0, width: 10, height: 10 }), /outside/);
});
