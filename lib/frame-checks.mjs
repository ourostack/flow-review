// Checks on painted frames (the JPEGs a BeginFrame recording writes; see docs/deterministic-frames.md).
// They read pixels, so a state the DOM holds but the screen never showed (opacity 0, an unpainted pane) is caught.
import fs from "node:fs";
import path from "node:path";
import jpeg from "jpeg-js";

export const FRAME_MS = 1000 / 60;

/** A pane is blank when this share of its pixels sit within `tolerance` (per channel) of its most common colour. */
export const BLANK_DEFAULTS = Object.freeze({ tolerance: 6, share: 0.995, minRun: 2, step: 3 });

/** Decode a JPEG into { width, height, data } (RGBA). */
export function decodeFrame(bytes) {
  const { width, height, data } = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true });
  return { width, height, data };
}

/**
 * Whether a rectangle of a decoded frame is near-uniform: a blank pane, however its background is coloured.
 * `rect` is { x, y, width, height } in pixels, clipped to the frame. Samples every `step`th pixel in both directions.
 * @returns {{ blank: boolean, share: number, colour: [number, number, number] }}
 */
export function regionBlank(img, rect, { tolerance = BLANK_DEFAULTS.tolerance, share = BLANK_DEFAULTS.share, step = BLANK_DEFAULTS.step } = {}) {
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(img.width, Math.ceil(rect.x + rect.width));
  const y1 = Math.min(img.height, Math.ceil(rect.y + rect.height));
  if (x1 <= x0 || y1 <= y0) throw new Error("the rectangle lies outside the frame");
  // The most common colour, found on a 4-bit-per-channel histogram, then every sample is compared to it exactly.
  const buckets = new Map();
  const samples = [];
  for (let y = y0; y < y1; y += step) {
    for (let x = x0; x < x1; x += step) {
      const i = (y * img.width + x) * 4;
      const r = img.data[i], g = img.data[i + 1], b = img.data[i + 2];
      samples.push(r, g, b);
      const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      buckets.set(key, (buckets.get(key) ?? 0) + 1);
    }
  }
  let topKey = 0, top = -1;
  for (const [key, n] of buckets) if (n > top) { top = n; topKey = key; }
  let sr = 0, sg = 0, sb = 0, count = 0;
  for (let i = 0; i < samples.length; i += 3) {
    const key = ((samples[i] >> 4) << 8) | ((samples[i + 1] >> 4) << 4) | (samples[i + 2] >> 4);
    if (key === topKey) { sr += samples[i]; sg += samples[i + 1]; sb += samples[i + 2]; count++; }
  }
  const colour = [Math.round(sr / count), Math.round(sg / count), Math.round(sb / count)];
  let near = 0;
  const total = samples.length / 3;
  for (let i = 0; i < samples.length; i += 3) {
    if (Math.abs(samples[i] - colour[0]) <= tolerance && Math.abs(samples[i + 1] - colour[1]) <= tolerance && Math.abs(samples[i + 2] - colour[2]) <= tolerance) near++;
  }
  const fraction = near / total;
  return { blank: fraction >= share, share: fraction, colour };
}

/**
 * Runs of consecutive blank frames in a recording.
 * Only a run that the pane's content surrounds counts as a flash of blank: a recording that starts or ends blank
 * reports the run with `open: "start" | "end" | "both"` so the caller decides (a pane that never filled is `both`).
 * @param {Array<Buffer | Uint8Array>} frames JPEG bytes in order, one per 60 Hz frame
 * @param {{ x: number, y: number, width: number, height: number }} rect the pane to watch
 * @param {{ minRun?: number, tolerance?: number, share?: number, step?: number, frameMs?: number }} [opts]
 * @returns {Array<{ check: "blankPane", start: number, end: number, frames: number, ms: number, open?: string, colour: number[] }>}
 */
export function blankRuns(frames, rect, opts = {}) {
  const { minRun = BLANK_DEFAULTS.minRun, frameMs = FRAME_MS } = opts;
  const runs = [];
  let start = -1;
  let colour = null;
  const close = (end) => {
    const length = end - start + 1;
    if (length >= minRun) {
      const open = start === 0 && end === frames.length - 1 ? "both" : start === 0 ? "start" : end === frames.length - 1 ? "end" : undefined;
      runs.push({ check: "blankPane", start, end, frames: length, ms: Math.round(length * frameMs), ...(open ? { open } : {}), colour });
    }
    start = -1;
  };
  frames.forEach((bytes, index) => {
    const result = regionBlank(decodeFrame(bytes), rect, opts);
    if (result.blank) {
      if (start < 0) { start = index; colour = result.colour; }
    } else if (start >= 0) {
      close(index - 1);
    }
  });
  if (start >= 0) close(frames.length - 1);
  return runs;
}

/** blankRuns over a directory of NNNNN.jpg frames, as the journeys driver writes them. */
export function blankRunsInDir(dir, rect, opts = {}) {
  const names = fs.readdirSync(dir).filter((name) => name.endsWith(".jpg")).sort();
  return blankRuns(names.map((name) => fs.readFileSync(path.join(dir, name))), rect, opts);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [dir, rectText, ...rest] = process.argv.slice(2);
  const usage = "usage: node lib/frame-checks.mjs <frames-dir> <x,y,width,height> [--min-run n] [--fps n]";
  if (!dir || !/^\d+(,\d+){3}$/.test(rectText ?? "")) { console.error(usage); process.exit(2); }
  const [x, y, width, height] = rectText.split(",").map(Number);
  const at = rest.indexOf("--min-run");
  const minRun = at >= 0 ? Number(rest[at + 1]) : undefined;
  const fpsAt = rest.indexOf("--fps");
  const fps = fpsAt >= 0 ? Number(rest[fpsAt + 1]) : undefined;
  const runs = blankRunsInDir(dir, { x, y, width, height }, { ...(minRun ? { minRun } : {}), ...(fps ? { frameMs: 1000 / fps } : {}) });
  for (const run of runs) console.log(JSON.stringify(run));
  // A run bracketed by content is a flash of blank; one touching the recording's edge is for the caller to judge.
  process.exit(runs.some((run) => !run.open) ? 1 : 0);
}
