// Evidence crops: the whole marked box, scaled to fit rather than cut off, under the size cap.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checks } from '../lib/index.mjs';
import { crop, closeEncoder, MAX_BYTES } from '../lib/evidence.mjs';
import { pageWith, launch, close } from './helpers.mjs';

const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.scratch', 'evidence-test');
after(async () => { await closeEncoder(); await close(); fs.rmSync(out, { recursive: true, force: true }); });

test('a large empty area is cropped whole, scaled to 1000 px, under 300 KB', async () => {
  const page = await pageWith('<main><section id="big" style="height:1300px"><p>One line in a big section.</p></section></main>', { width: 2000, height: 1400 });
  const [f] = (await checks.deadSpace(page)).filter((x) => !x.pass);
  assert.ok(f.offset.w > 1500 && f.offset.h > 1000, JSON.stringify(f.offset));
  const rel = await crop(page, await launch(), out, f);
  const file = path.join(out, rel);
  assert.ok(fs.statSync(file).size < MAX_BYTES);
  const size = await page.evaluate(async (src) => { const i = new Image(); i.src = src; await i.decode(); return [i.naturalWidth, i.naturalHeight]; }, `data:image/${rel.endsWith('.webp') ? 'webp' : 'png'};base64,${fs.readFileSync(file).toString('base64')}`);
  assert.ok(Math.max(...size) <= 1000 && Math.max(...size) >= 900, `scaled to fit: ${size}`);
  assert.ok(size[0] / size[1] > 1.2, `the whole wide area, not a corner: ${size}`);
  await page.context().close();
});

/** The saved crop's size, and where its red box is (null without one). */
async function boxed(page, rel) {
  const src = `data:image/${rel.endsWith('.webp') ? 'webp' : 'png'};base64,${fs.readFileSync(path.join(out, rel)).toString('base64')}`;
  return page.evaluate(async (s) => {
    const i = new Image();
    i.src = s;
    await i.decode();
    const c = Object.assign(document.createElement('canvas'), { width: i.naturalWidth, height: i.naturalHeight });
    const g = c.getContext('2d');
    g.drawImage(i, 0, 0);
    const { data } = g.getImageData(0, 0, c.width, c.height);
    let [l, t, r, b] = [Infinity, Infinity, -1, -1];
    for (let p = 0; p < data.length; p += 4) {
      if (data[p] < 200 || data[p + 1] > 30 || data[p + 2] > 30) continue;
      const x = (p / 4) % c.width;
      const y = Math.floor(p / 4 / c.width);
      [l, t, r, b] = [Math.min(l, x), Math.min(t, y), Math.max(r, x), Math.max(b, y)];
    }
    return { w: c.width, h: c.height, red: r < 0 ? null : { x: l, y: t, w: r - l + 1, h: b - t + 1 } };
  }, src);
}
const refOf = (page, selector) => page.evaluate((s) => window.__fr.ref(document.querySelector(s)), selector);
const near = (a, b, what) => { for (const k of Object.keys(b)) assert.ok(Math.abs(a[k] - b[k]) <= 1, `${what}: ${JSON.stringify(a)}, not ${JSON.stringify(b)}`); };

// The page's own popover styles, and a transform that would move a box fixed inside the dialog.
const LAYERED = `<style>
  [popover] { opacity: 0.2; transform: translateX(40px); padding: 30px; }
  dialog { position: fixed; left: 100px; top: 80px; margin: 0; width: 300px; height: 400px; box-sizing: border-box; padding: 20px; border: 1px solid #333; overflow: hidden; transform: translateX(10px); }
  #menu { inset: auto; left: 500px; top: 60px; margin: 0; width: 200px; height: 240px; box-sizing: border-box; padding: 10px; border: 0; opacity: 1; transform: none; }
</style><main><h1>Books</h1><button id="plain">Offer</button></main>
<dialog aria-label="Offer a book"><label>Title <input></label><button id="add">Add</button></dialog>
<div id="menu" popover="manual"><button id="item">Copy link</button></div>`;

for (const [layer, open, selector, box] of [
  ['modal dialog', () => document.querySelector('dialog').showModal(), 'dialog', { x: 110, y: 80, w: 300, h: 400 }],
  ['popover', () => document.querySelector('#menu').showPopover(), '#menu', { x: 500, y: 60, w: 200, h: 240 }],
]) {
  test(`a fault in a ${layer} is boxed in red, with the whole ${layer} around it`, async () => {
    const page = await pageWith(LAYERED);
    await page.evaluate(open);
    const area = { x: 20, y: 120, w: 128, h: 64 };
    const rel = await crop(page, await launch(), out, { ref: await refOf(page, selector), offset: area });
    const pic = await boxed(page, rel);
    assert.ok(pic.red, 'the picture has a red box');
    near(pic.red, { x: 16 + area.x - 3, y: 16 + area.y - 3, w: area.w + 6, h: area.h + 6 }, 'round the empty area');
    near(pic, { w: box.w + 32, h: box.h + 32 }, `the whole ${layer}`);
    const inside = await boxed(page, await crop(page, await launch(), out, { ref: await refOf(page, selector === 'dialog' ? '#add' : '#item') }));
    assert.ok(inside.red, 'a control in it is boxed too');
    near(inside, { w: box.w + 32, h: box.h + 32 }, `the whole ${layer} round its control`);
    assert.equal(await page.evaluate(() => document.querySelectorAll('#__fr-mark').length), 0, 'the box is gone from the page');
    assert.ok(await page.evaluate((s) => document.querySelector(s).matches(':modal, :popover-open'), selector), `the ${layer} is still open`);
    await page.context().close();
  });
}

test('an empty area far down a dialog that scrolls is brought into view and boxed', async () => {
  const page = await pageWith(`<dialog style="width:300px;height:400px;padding:0;border:0;overflow:auto"><div id="tall" style="height:1600px">Books</div></dialog>`);
  await page.evaluate(() => document.querySelector('dialog').showModal());
  const ref = await refOf(page, '#tall');
  const small = await boxed(page, await crop(page, await launch(), out, { ref, offset: { x: 20, y: 1200, w: 200, h: 100 } }));
  near(small.red, { w: 206, h: 106 }, 'the area, whole');
  near(small, { w: 332, h: 432 }, 'the whole dialog');
  // An area taller than the dialog: what the dialog shows of it.
  const big = await boxed(page, await crop(page, await launch(), out, { ref, offset: { x: 20, y: 800, w: 200, h: 780 } }));
  near(big.red, { w: 206, h: 406 }, 'as much as the dialog shows');
  await page.context().close();
});

test('only what a scroller in the dialog shows of the fault is boxed, however it scrolls', async () => {
  const page = await pageWith(`<dialog style="width:300px;padding:0;border:0"><header style="height:60px">Title</header><div style="height:240px;overflow:auto;scroll-behavior:smooth"><div id="tall" style="height:1600px">Books</div></div><footer style="height:60px">Save</footer></dialog>`);
  await page.evaluate(() => document.querySelector('dialog').showModal());
  const pic = await boxed(page, await crop(page, await launch(), out, { ref: await refOf(page, '#tall'), offset: { x: 20, y: 800, w: 200, h: 780 } }));
  near(pic.red, { w: 206, h: 246 }, 'the part of the area on screen');
  near(pic, { w: 332, h: 392 }, 'the whole dialog');
  await page.context().close();
});

test('a menu that its scroller does not cut off is boxed whole', async () => {
  const page = await pageWith(`<dialog style="width:300px;height:400px;padding:0;border:0"><div style="height:100px;overflow:auto"><div id="menu" style="position:absolute;top:20px;left:20px;width:200px;height:200px">Books</div></div></dialog>`);
  await page.evaluate(() => document.querySelector('dialog').showModal());
  const pic = await boxed(page, await crop(page, await launch(), out, { ref: await refOf(page, '#menu') }));
  near(pic.red, { w: 206, h: 206 }, 'the whole menu');
  await page.context().close();
});

test('the page\'s own backdrop style leaves the dialog in the picture as it is on screen', async () => {
  const page = await pageWith(`<style>::backdrop { background: #000 !important; }</style><dialog style="width:300px;height:200px;padding:0;border:0;background:#fff"><p id="p" style="margin:80px 100px;width:60px">Books</p></dialog>`);
  await page.evaluate(() => document.querySelector('dialog').showModal());
  const rel = await crop(page, await launch(), out, { ref: await refOf(page, '#p') });
  const src = `data:image/png;base64,${fs.readFileSync(path.join(out, rel)).toString('base64')}`;
  const [inside, outside] = await page.evaluate(async (s) => {
    const i = new Image();
    i.src = s;
    await i.decode();
    const c = Object.assign(document.createElement('canvas'), { width: i.naturalWidth, height: i.naturalHeight });
    const g = c.getContext('2d');
    g.drawImage(i, 0, 0);
    return [[30, 30], [5, 5]].map(([x, y]) => [...g.getImageData(x, y, 1, 1).data.slice(0, 3)]);
  }, src);
  assert.deepEqual(inside, [255, 255, 255], 'the dialog is white');
  assert.deepEqual(outside, [0, 0, 0], 'its own backdrop is still there');
  assert.equal(await page.evaluate(() => document.adoptedStyleSheets.length), 0, 'nothing is left on the page');
  await page.context().close();
});

test('a fault on the page itself is boxed as closely as before', async () => {
  const page = await pageWith(LAYERED);
  const r = await page.evaluate(() => { const b = document.querySelector('#plain').getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; });
  const pic = await boxed(page, await crop(page, await launch(), out, { ref: await refOf(page, '#plain') }));
  const left = Math.min(16, r.x);
  near(pic, { w: r.w + 32, h: r.h + 32 }, 'the button and 32 px more');
  near(pic.red, { x: left - 3, y: 13, w: r.w + 6, h: r.h + 6 }, 'round the button');
  await page.context().close();
});
