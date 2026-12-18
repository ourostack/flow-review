// Writes JSON to a file in pieces. A report with many filmstrip frames, each holding its page geometry, serializes to
// more characters than a V8 string can hold (about 512 million), so `JSON.stringify` throws "Invalid string length"; one
// near that size is flattened into a second copy to write, which can abort the process. Nothing here builds the whole
// text: the output is the same as `JSON.stringify(value, null, 1)`, written a megabyte at a time.
import fs from 'node:fs';

const CHUNK = 1 << 20;

/** Writes every byte of `data`; `fs.writeSync` may write fewer bytes than asked, so the rest is retried. */
export function writeAll(fd, data, writeSync = fs.writeSync) {
  const bytes = Buffer.from(data, 'utf8');
  let at = 0;
  while (at < bytes.length) {
    const n = writeSync(fd, bytes, at, bytes.length - at);
    if (!(n > 0)) throw new Error(`write made no progress at byte ${at} of ${bytes.length}`);
    at += n;
  }
}

/** Writes `text` pieces to a file descriptor, flushing about every CHUNK characters. */
export function sink(fd, write = (data) => writeAll(fd, data)) {
  let buf = [];
  let size = 0;
  const flush = () => { if (size) write(buf.join('')); buf = []; size = 0; };
  return { put(text) { buf.push(text); size += text.length; if (size >= CHUNK) flush(); }, flush };
}

function emit(value, indent, out, depth) {
  const raw = value !== null && typeof value === 'object' && typeof value.toJSON === 'function' ? value.toJSON() : value;
  if (raw === null || typeof raw !== 'object') { out.put(JSON.stringify(raw) ?? 'null'); return; }
  const pad = indent.repeat(depth + 1);
  const close = indent.repeat(depth);
  if (Array.isArray(raw)) {
    if (!raw.length) { out.put('[]'); return; }
    out.put(`[\n${pad}`);
    for (let i = 0; i < raw.length; i++) {
      if (i) out.put(`,\n${pad}`);
      emit(raw[i], indent, out, depth + 1);
    }
    out.put(`\n${close}]`);
    return;
  }
  const keys = Object.keys(raw).filter((k) => { const v = raw[k]; return v !== undefined && typeof v !== 'function' && typeof v !== 'symbol'; });
  if (!keys.length) { out.put('{}'); return; }
  out.put(`{\n${pad}`);
  keys.forEach((k, i) => {
    if (i) out.put(`,\n${pad}`);
    out.put(`${JSON.stringify(k)}: `);
    emit(raw[k], indent, out, depth + 1);
  });
  out.put(`\n${close}}`);
}

/** The text of `JSON.stringify(value, null, 1)` plus `tail`, in pieces to `out`. Plain data only. */
export function writeJsonTo(out, value, tail = '\n') {
  emit(value, ' ', out, 0);
  out.put(tail);
  out.flush();
}

/** Writes `value` to `file` as `JSON.stringify(value, null, 1)` and a newline would, without building that text. */
export function writeJsonFile(file, value) {
  const fd = fs.openSync(file, 'w');
  try { writeJsonTo(sink(fd), value); } finally { fs.closeSync(fd); }
}

/** Writes one JSON value per line, as `items.map((x) => `${JSON.stringify(x)}\n`).join('')` would; appends when asked. */
export function writeJsonLines(file, items, { append = false } = {}) {
  const fd = fs.openSync(file, append ? 'a' : 'w');
  try {
    const out = sink(fd);
    for (const item of items) out.put(`${JSON.stringify(item)}\n`);
    out.flush();
  } finally { fs.closeSync(fd); }
}
