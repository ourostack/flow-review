// A report too big for one JavaScript string still gets written: report.json, the judge packets and findings.jsonl are
// written in pieces, with the text `JSON.stringify` would give.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sink, writeAll, writeJsonTo, writeJsonFile, writeJsonLines } from '../lib/json-file.mjs';

const same = (value) => {
  const pieces = [];
  writeJsonTo(sink(0, (data) => pieces.push(data)), value);
  assert.equal(pieces.join(''), `${JSON.stringify(value, null, 1)}\n`);
};

test('the pieces join to exactly what JSON.stringify gives for plain data', () => {
  same({ a: 1, b: [], c: {}, d: [1, [2, [3, {}]], { e: null }], f: undefined, g: () => 1, h: 'é"\n\u2028😀', i: new Date(0), j: [undefined, () => 1] });
  same([]);
  same({});
  same('text');
  same(null);
  same({ nested: { deeper: { deepest: [{ x: 1.5, y: -0, z: 1e21 }] } } });
});

test('a value whose text is past the string limit is written in small pieces', () => {
  const geometry = { rows: Array.from({ length: 2000 }, (_, i) => ({ key: i, selector: `main > div:nth-child(${i}) > p`, ancestors: ['a', 'b', 'c', 'd'] })) };
  // 1500 frames sharing one geometry: well over 2^29 characters, with only one copy in memory.
  const strip = { frames: Array.from({ length: 1500 }, (_, index) => ({ index, geometry })) };
  let total = 0;
  let biggest = 0;
  writeJsonTo(sink(0, (data) => { total += data.length; biggest = Math.max(biggest, data.length); }), { filmstrips: [strip] });
  assert.ok(total > 2 ** 29, `wrote ${total} characters`);
  assert.ok(biggest < 4 * 1024 * 1024, `the biggest piece was ${biggest} characters`);
});

test('files are written as JSON.stringify and a line per finding would write them', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-json-'));
  const report = { schema: 'x', list: [{ a: 1 }, { b: [2, 3] }], empty: {} };
  writeJsonFile(path.join(dir, 'report.json'), report);
  assert.equal(fs.readFileSync(path.join(dir, 'report.json'), 'utf8'), `${JSON.stringify(report, null, 1)}\n`);
  const lines = path.join(dir, 'findings.jsonl');
  writeJsonLines(lines, [{ a: 1 }, { b: 2 }]);
  writeJsonLines(lines, [{ c: 3 }], { append: true });
  assert.equal(fs.readFileSync(lines, 'utf8'), '{"a":1}\n{"b":2}\n{"c":3}\n');
  writeJsonLines(lines, []);
  assert.equal(fs.readFileSync(lines, 'utf8'), '');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('sparse arrays write null for holes, as JSON.stringify does', () => {
  // eslint-disable-next-line no-sparse-arrays
  same({ a: [, 1, , ], b: [[, 'x']] });
});

test('writeAll retries a short write, keeping multi-byte text whole, and fails when no progress is made', () => {
  const got = [];
  const short = (fd, bytes, at, len) => { const n = Math.min(len, 2); got.push(...bytes.subarray(at, at + n)); return n; };
  writeAll(1, 'a\u00e9\u2603z', short);
  assert.equal(Buffer.from(got).toString('utf8'), 'a\u00e9\u2603z');
  assert.throws(() => writeAll(1, 'abc', () => 0), /no progress/);
});
