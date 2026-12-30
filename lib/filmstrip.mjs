import fs from 'node:fs';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { save, shrink } from './evidence.mjs';

export const DEFAULT_FILMSTRIP_INTERVAL_MS = 100;
export const DEFAULT_FILMSTRIP_OBSERVATION_MS = 1000;
export const MAX_FILMSTRIP_WINDOW_MS = 3000;
// A backdrop blur this heavy is glass that washes the text under it out, not an edge that cuts it: Ouro AX's cut-text WASH_BLUR_PX.
const WASH_BLUR_PX = 48;
// Small text washes out sooner: scrolled text is washed once the blur is as tall as its line, never below this floor, never above WASH_BLUR_PX.
const WASH_FLOOR_PX = 16;
const washBlurPx = (lineHeight) => Math.min(WASH_BLUR_PX, Math.max(WASH_FLOOR_PX, Number.isFinite(lineHeight) ? lineHeight : WASH_BLUR_PX));

const retainedFrameImagesByOutDir = new Map();
const clock = () => performance.now();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function phaseForScreencastFrame({ timestamp, firstTimestamp, firstReceivedAt, actionDoneAt }) {
  const frameAt = firstReceivedAt + (timestamp - firstTimestamp) * 1000;
  return actionDoneAt !== null && frameAt >= actionDoneAt ? 'post-settle' : 'transition';
}

// Node timers can wake before a fractional deadline. Never assign that wakeup to the preceding slot.
export async function waitForFilmstripSlot(start, slot, intervalMs, now = clock, delay = sleep) {
  const deadline = start + slot * intervalMs;
  let at = now();
  while (at < deadline) {
    await delay(deadline - at);
    at = now();
  }
  const currentSlot = Math.max(slot, Math.floor((at - start) / intervalMs));
  return { at, slot: currentSlot, missed: currentSlot - slot };
}

/**
 * Reads what `observe` writes in the page: a letter for each value's type, then a string's length and text, a number and
 * `;`, or how many items or keys follow. Every value comes back as it was, NaN, -0 and undefined included.
 */
function readAnswer(text) {
  let at = 0;
  const upTo = (mark) => {
    const end = text.indexOf(mark, at);
    const part = text.slice(at, end);
    at = end + 1;
    return Number(part);
  };
  const value = () => {
    const type = text[at++];
    if (type === 's') {
      const length = upTo(':');
      at += length;
      return text.slice(at - length, at);
    }
    if (type === 'n') return upTo(';');
    if (type === 'a') return Array.from({ length: upTo(':') }, value);
    if (type === 'o') return Object.fromEntries(Array.from({ length: upTo(':') }, () => [value(), value()]));
    return { t: true, f: false, z: null }[type];
  };
  return value();
}

export async function observe(page, operation = 'sample') {
  // Playwright never answers a read asked for between a page's navigation and its next document if the page closes or
  // crashes first.
  let onClose;
  let onCrash;
  const gone = new Promise((_, reject) => {
    onClose = () => reject(new Error('the page closed before it could be read'));
    onCrash = () => reject(new Error('the page crashed before it could be read'));
    page.once('close', onClose);
    page.once('crash', onCrash);
  });
  // The answer comes back as one string (readAnswer says how it is written). Playwright copies any other answer value by
  // value on the page's main thread. For the samples between two screencast pictures, that held a page on a busy machine
  // for longer than a 104 ms flicker lasts, with nothing sampled meanwhile, and the longer it took, the more samples the
  // next read had to copy (#614).
  const read = page.evaluate(async (command) => {
    // Not JSON: it has no word for the NaN an SVG element's offsets give, and the page can have changed how it is written.
    const write = (value) => {
      if (typeof value === 'string') return `s${value.length}:${value}`;
      if (typeof value === 'number') return value === 0 && 1 / value < 0 ? 'n-0;' : `n${value};`;
      if (value === true) return 't';
      if (value === false) return 'f';
      if (value === null) return 'z';
      if (typeof value !== 'object') return 'u';
      let out;
      if (Array.isArray(value)) {
        out = `a${value.length}:`;
        for (let i = 0; i < value.length; i++) out += write(value[i]);
        return out;
      }
      const keys = Object.keys(value);
      out = `o${keys.length}:`;
      for (let i = 0; i < keys.length; i++) out += write(keys[i]) + write(value[keys[i]]);
      return out;
    };
    // Whether two values hold the same: a repeated sample is told from a new one without writing either.
    const same = (a, b) => {
      if (a === b || (Number.isNaN(a) && Number.isNaN(b))) return true;
      if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
      const keys = Object.keys(a);
      if (keys.length !== Object.keys(b).length) return false;
      for (let i = 0; i < keys.length; i++) if (!same(a[keys[i]], b[keys[i]])) return false;
      return true;
    };
    const answer = await (async () => {
    const observer = window.__flowReviewFilmstripFrames;
    const documentId = () => window.__fr?.doc ?? (window.__flowReviewDocument ??= Math.random().toString(36).slice(2));
    if (command === 'document') return documentId();
    if (command === 'windowName') return window.name;
    // When the page first painted, on its own clock, once it has.
    if (command === 'painted') {
      const paint = () => performance.getEntriesByType('paint').find((entry) => entry.name === 'first-paint');
      if (!paint()) await new Promise((resolve) => { new PerformanceObserver(() => { if (paint()) resolve(); }).observe({ type: 'paint', buffered: true }); });
      return paint().startTime;
    }
    if (command === 'drain') {
      if (!observer) return null;
      return observer.frames.splice(0);
    }
    if (command === 'stop') {
      if (!observer) return [];
      observer.active = false;
      return observer.frames.splice(0);
    }
    // Takes what was sampled since the last take, but only the samples whose geometry differs from the one before: a
    // repeat tells no detector anything, and a second of an idle page would otherwise cross the protocol sixty times.
    // When every sample was taken still counts (an interval with no screenshot is covered by them), so `times` keeps
    // each one's.
    const takeChanged = (state) => {
      const samples = [];
      const times = [];
      for (const { at, geometry } of state.frames.splice(0)) {
        times.push({ at, documentId: geometry.documentId });
        if (!same(geometry, state.last)) samples.push({ at, geometry });
        state.last = geometry;
      }
      return { now: performance.now(), url: location.href, times, samples };
    };
    if (command === 'stopChanged') {
      if (!observer) return { samples: [], times: [] };
      observer.active = false;
      observer.sampled?.();
      return takeChanged(observer);
    }
    // Answers as soon as the page has drawn something new, or after 100 ms. It doesn't wait to gather more: sending holds the
    // page's main thread, and several samples of a large page sent at once would hold it long enough to count as jank.
    if (command === 'nextChanged') {
      if (!observer?.active) return null;
      const until = performance.now() + 100;
      const taken = { times: [], samples: [] };
      do {
        if (!observer.frames.length) {
          await new Promise((resolve) => { observer.sampled = resolve; setTimeout(resolve, Math.max(0, until - performance.now())); });
        }
        const { times, samples, ...page } = takeChanged(observer);
        Object.assign(taken, page);
        taken.times.push(...times);
        taken.samples.push(...samples);
      } while (observer.active && !taken.samples.length && performance.now() < until);
      return taken;
    }
    if (command === 'animationFrame') await new Promise((resolve) => requestAnimationFrame(resolve));
    const inputState = window.__flowReviewFilmstripInput ??= { sequence: 0, installed: false };
    if (!inputState.installed) {
      const noteInput = () => { inputState.sequence++; };
      for (const type of ['pointerdown', 'pointermove', 'pointerup', 'keydown', 'keyup', 'wheel', 'touchstart', 'touchmove', 'touchend']) {
        addEventListener(type, noteInput, { capture: true, passive: true });
      }
      inputState.installed = true;
    }
    const collect = () => {
    const at = performance.now();
    const viewport = { width: innerWidth, height: innerHeight };
    const candidates = [...document.querySelectorAll('body *')];
    const nodes = candidates.filter((el) => {
      const tag = el.localName;
      const interactive = el.matches('a[href],button,input,select,textarea,[role="button"],[role="link"]');
      const structural = /^(main|header|nav|footer|aside|section|article|h[1-6]|p|li|ul|ol|blockquote|pre|label|summary)$/.test(tag)
        || el.matches('[role="main"],[role="banner"],[role="navigation"],[role="contentinfo"],[role="region"],[data-filmstrip-content],.container,.content,.page-content');
      const directText = [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim());
      const named = (node) => /spin|loading|progress/i.test(`${node.id} ${typeof node.className === 'string' ? node.className : ''}`);
      const activity = el.matches('[aria-busy="true"],[role="progressbar"]')
        || (el.matches('[role="status"]') && /(loading|waiting|saving|processing|pending)/i.test(el.textContent ?? ''))
        || (matchMedia('(prefers-reduced-motion: reduce)').matches
          ? !interactive && named(el)
          : el.getAnimations({ subtree: interactive }).some((a) => {
            const end = a.effect?.getComputedTiming().endTime;
            return a.playState === 'running' && typeof end === 'number' && !Number.isFinite(end) && named(a.effect.target ?? el);
          }));
      return interactive || structural || directText || activity;
    });
    // A page can hold more matching elements than the limit; the ones taking up space are measured first, so what is dropped is what no frame shows.
    const drawn = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const sampled = [...nodes.filter(drawn), ...nodes.filter((el) => !drawn(el))].slice(0, 2000);
    const elements = sampled.map((el) => {
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      let layoutX = 0;
      let layoutY = 0;
      for (let n = el; n; n = n.offsetParent) {
        layoutX += n.offsetLeft;
        layoutY += n.offsetTop;
      }
      const directText = [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim());
      const textLines = [];
      for (const child of el.childNodes) {
        if (child.nodeType !== Node.TEXT_NODE || !child.textContent.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(child);
        for (const line of range.getClientRects()) {
          if (line.width > 0 && line.height > 0) textLines.push({ x: line.x, y: line.y, width: line.width, height: line.height });
        }
      }
      let opacity = 1;
      let clip = { left: 0, top: 0, right: viewport.width, bottom: viewport.height };
      const ancestors = [];
      for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
        const s = getComputedStyle(n);
        opacity *= Number(s.opacity || 1);
        if (n !== el && window.__fr) ancestors.push(window.__fr.ref(n));
        if (n === el) continue;
        const b = n.getBoundingClientRect();
        if (s.overflowX !== 'visible') { clip.left = Math.max(clip.left, b.left + n.clientLeft); clip.right = Math.min(clip.right, b.left + n.clientLeft + n.clientWidth); }
        if (s.overflowY !== 'visible') { clip.top = Math.max(clip.top, b.top + n.clientTop); clip.bottom = Math.min(clip.bottom, b.top + n.clientTop + n.clientHeight); }
      }
      const rendered = style.display !== 'none' && style.visibility !== 'hidden' && r.width > 0 && r.height > 0;
      const left = Math.max(r.left, clip.left);
      const top = Math.max(r.top, clip.top);
      const right = Math.min(r.right, clip.right);
      const bottom = Math.min(r.bottom, clip.bottom);
      const area = Math.max(0, r.width) * Math.max(0, r.height);
      const clippedArea = Math.max(0, right - left) * Math.max(0, bottom - top);
      const animations = el.getAnimations().filter((a) => a.playState === 'running');
      const interactive = el.matches('a[href],button,input,select,textarea,[role="button"],[role="link"]');
      const chrome = /^(header|nav|footer)$/.test(el.localName)
        || el.matches('[role="banner"],[role="navigation"],[role="contentinfo"]')
        || ['fixed', 'sticky'].includes(style.position);
      const named = (node) => /spin|loading|progress/i.test(`${node.id} ${typeof node.className === 'string' ? node.className : ''}`);
      const spinner = el.matches('[aria-busy="true"],[role="progressbar"]')
        || (el.matches('[role="status"]') && /(loading|waiting|saving|processing|pending)/i.test(el.textContent ?? ''))
        || (matchMedia('(prefers-reduced-motion: reduce)').matches
          ? !interactive && named(el)
          : el.getAnimations({ subtree: interactive }).some((a) => {
            const end = a.effect?.getComputedTiming().endTime;
            return a.playState === 'running' && typeof end === 'number' && !Number.isFinite(end) && named(a.effect.target ?? el);
          }));
      return {
        key: window.__fr?.ref(el) ?? nodes.indexOf(el) + 1,
        selector: window.__fr?.selector(el) ?? el.localName,
        label: window.__fr?.label(el) ?? el.getAttribute('aria-label') ?? el.textContent?.trim().slice(0, 50) ?? '',
        text: (el.innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120),
        directText,
        textLines,
        kind: interactive ? 'control' : spinner ? 'spinner' : chrome ? 'chrome' : /^(main|section|article|aside|ul|ol)$/.test(el.localName) || el.matches('[data-filmstrip-content],.container,.content,.page-content') ? 'container' : 'content',
        position: style.position,
        zIndex: style.zIndex,
        ancestors,
        rect: { x: r.x, y: r.y, width: r.width, height: r.height },
        layoutRect: { x: layoutX, y: layoutY, width: el.offsetWidth, height: el.offsetHeight },
        opacity,
        rendered,
        visible: rendered && opacity > 0.05,
        transformed: style.transform !== 'none',
        clipped: area > 0 ? 1 - clippedArea / area : 0,
        offscreen: r.left < 0 || r.top < 0 || r.right > viewport.width || r.bottom > viewport.height,
        spinner,
        runningAnimations: animations.length,
        persistentAnimations: animations.filter((a) => !Number.isFinite(a.effect?.getComputedTiming().endTime ?? Infinity)).length,
      };
    });
    const colorAlpha = (color) => {
      if (!color || color === 'transparent') return 0;
      const slash = color.match(/\/\s*([\d.]+)%?\s*\)$/);
      if (slash) return slash[0].includes('%') ? Number(slash[1]) / 100 : Number(slash[1]);
      const comma = color.match(/,\s*([\d.]+)%?\s*\)$/);
      if (comma && color.split(',').length === 4) return comma[0].includes('%') ? Number(comma[1]) / 100 : Number(comma[1]);
      return 1;
    };
    const effectiveOpacity = (el) => {
      let opacity = 1;
      for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
        opacity *= Number(getComputedStyle(node).opacity || 1);
      }
      return opacity;
    };
    // A backdrop-filter blurs what is behind its element, never what is inside it: an ancestor that holds the text does not blur it.
    const backdropBlur = (el, text) => {
      let blur = 0;
      for (let node = el; node && node.nodeType === 1 && !node.contains(text); node = node.parentElement) {
        const style = getComputedStyle(node);
        const match = /blur\(\s*([\d.]+)px/.exec(style.getPropertyValue('backdrop-filter') || style.getPropertyValue('-webkit-backdrop-filter'));
        if (match) blur = Math.max(blur, Number(match[1]));
      }
      return blur;
    };
    const scrolledUnder = (el) => {
      for (let node = el; node && node.nodeType === 1; node = node.parentElement) if (node.scrollTop > 0) return true;
      return false;
    };
    const occlusions = [];
    for (const chrome of sampled.filter((el) => {
      const style = getComputedStyle(el);
      return /^(header|nav|footer)$/.test(el.localName)
        || el.matches('[role="banner"],[role="navigation"],[role="contentinfo"]')
        || ['fixed', 'sticky'].includes(style.position);
    })) {
      const chromeKey = window.__fr?.ref(chrome) ?? nodes.indexOf(chrome) + 1;
      const chromeRect = chrome.getBoundingClientRect();
      for (const text of sampled.filter((el) => {
        if (el === chrome || chrome.contains(el) || el.contains(chrome)) return false;
        const interactive = el.matches('a[href],button,input,select,textarea,[role="button"],[role="link"]');
        const textKind = !interactive && (/^(main|section|article|aside|h[1-6]|p|li|ul|ol|blockquote|pre|label|summary)$/.test(el.localName)
          || el.matches('[role="main"],[role="region"],[data-filmstrip-content],.container,.content,.page-content')
          || [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim()));
        return textKind && el.isConnected;
      })) {
        const textKey = window.__fr?.ref(text) ?? nodes.indexOf(text) + 1;
        const lines = [...text.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim()).flatMap((node) => {
          const range = document.createRange();
          range.selectNodeContents(node);
          return [...range.getClientRects()].filter((line) => line.width > 0 && line.height > 0);
        });
        let weight = 0;
        let samples = 0;
        let box;
        let strongestLine = 0;
        let lineHeight = 0;
        let lightestBlur = Infinity;
        for (const line of lines) {
          let lineWeight = 0;
          for (let iy = 0; iy < 3; iy++) for (let ix = 0; ix < 5; ix++) {
            const x = line.left + (ix + 0.5) * line.width / 5;
            const y = line.top + (iy + 0.5) * line.height / 3;
            samples++;
            if (x < chromeRect.left || x > chromeRect.right || y < chromeRect.top || y > chromeRect.bottom) continue;
            const stack = document.elementsFromPoint(x, y);
            const chromeIndex = stack.findIndex((el) => el === chrome || chrome.contains(el));
            const textIndex = stack.findIndex((el) => el === text || text.contains(el));
            if (chromeIndex < 0 || textIndex < 0 || chromeIndex >= textIndex) continue;
            let remaining = 1;
            for (const el of stack.slice(chromeIndex, textIndex)) {
              if (!chrome.contains(el) && el !== chrome) continue;
              const style = getComputedStyle(el);
              const alpha = colorAlpha(style.backgroundColor);
              const imageAlpha = style.backgroundImage !== 'none' ? 1 : 0;
              const painted = effectiveOpacity(el) * Math.max(alpha, imageAlpha);
              remaining *= 1 - Math.min(1, Math.max(0, painted));
            }
            const pointWeight = 1 - remaining;
            if (pointWeight > 0) {
              lightestBlur = Math.min(lightestBlur, Math.max(0, ...stack.slice(chromeIndex, textIndex).filter((el) => el === chrome || chrome.contains(el)).map((el) => backdropBlur(el, text))));
            }
            weight += pointWeight;
            lineWeight += pointWeight;
          }
          if (lineWeight > strongestLine) {
            strongestLine = lineWeight;
            lineHeight = line.height;
            const left = Math.max(line.left, chromeRect.left);
            const top = Math.max(line.top, chromeRect.top);
            const right = Math.min(line.right, chromeRect.right);
            const bottom = Math.min(line.bottom, chromeRect.bottom);
            box = { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
          }
        }
        const coverage = samples ? weight / samples : 0;
        if (coverage > 0) {
          occlusions.push({
            chromeKey, textKey, coverage, samples, box, lineHeight,
            backdropBlur: Number.isFinite(lightestBlur) ? lightestBlur : 0,
            scrolled: scrolledUnder(text),
            decorative: Boolean(text.closest('[aria-hidden="true"]')),
          });
        }
      }
    }
    const animations = document.getAnimations().filter((a) => a.playState === 'running');
    return {
      at,
      geometry: {
        documentId: documentId(),
        viewport,
        devicePixelRatio,
        inputSequence: inputState.sequence,
        scroll: { x: scrollX, y: scrollY },
        elements,
        occlusions,
        truncatedElements: Math.max(0, nodes.length - elements.length),
        animations: {
          running: animations.length,
          persistent: animations.filter((a) => !Number.isFinite(a.effect?.getComputedTiming().endTime ?? Infinity)).length,
        },
      },
    };
    };
    if (command === 'start' || command === 'keep') {
      // 'keep' starts a sampler only in a document that has none running.
      if (command === 'keep' && observer?.active) return true;
      if (observer) observer.active = false;
      const state = window.__flowReviewFilmstripFrames = { active: true, frames: [] };
      // The sampler takes about a fifth of the main thread: after a collection that took c ms it skips frames until 4c
      // ms have passed, so on a busy page it doesn't slow the frames and screenshots it measures. It never skips them
      // for more than 20 ms, though. A skipped frame followed by a stall (a WebKit screenshot holds the page's frames for
      // up to 100 ms on a busy runner) left no sample for longer than a 104 ms flicker lasted (#595).
      // A frame in which the page changed the DOM is never skipped, though: a change shown for one frame, a one-frame
      // defect, would otherwise go unsampled whenever the collection before it was slow (#601).
      let nextAt = 0;
      let changed = false;
      const changes = new MutationObserver(() => { changed = true; });
      changes.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
      const tick = () => {
        if (!state.active) { changes.disconnect(); return; }
        const startedAt = performance.now();
        if (changes.takeRecords().length) changed = true;
        if (startedAt >= nextAt || changed) {
          changed = false;
          state.frames.push(collect());
          state.sampled?.();
          nextAt = startedAt + Math.min((performance.now() - startedAt) * 5, 20);
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      return true;
    }
    if (command === 'opened') {
      // The wall-clock time of the page's zero, from the moment the wall clock ticks. `performance.timeOrigin` would do
      // until the wall clock is adjusted or the machine sleeps. A page can stop its own `Date`, so the wait has an end.
      const from = Date.now();
      let now = from;
      for (let looks = 0; now === from && looks < 1e6; looks++) now = Date.now();
      const { navigationStart, domLoading } = performance.timing ?? {};
      // How long after its zero the page opened: until then the page before it is still on screen.
      return { now, originAt: now === from ? null : now - performance.now(), openedAfter: domLoading ? domLoading - navigationStart : null, sample: collect() };
    }
    return collect();
    })();
    return write(answer);
  }, operation);
  try {
    return readAnswer(await Promise.race([read, gone]));
  } finally {
    page.off('close', onClose);
    page.off('crash', onCrash);
  }
}

const followers = new WeakMap();

/**
 * Passes on what the page's sampler takes, as it takes it: a document that is left takes the rest with it (#1096). Returns
 * a function that stops the sampler and settles once everything it took has been passed on.
 */
function followSampler(page, take) {
  let stopped = false;
  followers.set(page, () => { stopped = true; });
  const following = (async () => {
    while (!stopped) {
      try {
        const taken = await observe(page, 'nextChanged');
        if (taken) take(taken);
        else await sleep(20);
      } catch (e) {
        if (page.isClosed() || /crashed/i.test(e.message)) return;
        await sleep(pageReplaced(e) ? 5 : 50);
      }
    }
  })();
  return async () => {
    stopped = true;
    const rest = await observe(page, 'stopChanged').catch(() => null);
    // A page that stops its own timers may never answer the last read.
    await Promise.race([following, sleep(1000)]);
    if (rest) take(rest);
  };
}

async function stableWindowName(page, index) {
  return await observe(page, 'windowName').catch(() => '') || `window-${index + 1}`;
}

function saveFrame(outDir, bytes) {
  return save(outDir, 'filmstrips', { bytes, ext: 'png' });
}

// How many times a frame or a geometry read is tried when the page is replaced while it is taken (#1099): a click can
// open a page that redirects at once.
const PAGE_TRIES = 3;
const pageReplaced = (e) => /Execution context was destroyed|Cannot find (?:execution )?context/i.test(String(e?.message ?? e));

/** One geometry read and when it was made, made again in the page that opened when a navigation cut it short. */
async function readGeometry(page) {
  for (let tries = 1; ; tries++) {
    const startAt = clock();
    try {
      const result = await observe(page);
      return { result, startAt, endAt: clock(), url: page.url() };
    } catch (e) {
      if (tries === PAGE_TRIES || !pageReplaced(e)) throw e;
    }
  }
}

/**
 * Takes one frame: a picture and the geometry of the same page. The two are taken side by side, so a page replaced
 * meanwhile leaves the frame without geometry, or with one page's picture and the other's geometry. Such a frame is
 * taken again, of the page that opened (#1099), up to PAGE_TRIES times in all; after that it keeps no geometry, and says so.
 */
export async function takeSample({ page, outDir, frames, errors, ...options }) {
  let navigated;
  const noteNavigation = (frame) => { if (!frame.parentFrame()) navigated = true; };
  page.on('framenavigated', noteNavigation);
  let taken;
  let replaced;
  try {
    for (let tries = 1; tries <= PAGE_TRIES; tries++) {
      // A read can fail just before its navigation is told of. Once the page that opened answers, it has been, so the
      // same navigation doesn't count against the next try.
      if (taken) await observe(page, 'document').catch(() => null);
      navigated = false;
      // Asked for first, so it names the page as it was before the picture and the geometry.
      const before = observe(page, 'document').catch(() => null);
      const frame = await takeFrame({ page, index: frames.length, ...options });
      // A page that closed while its frame was taken again has nothing more to show: the frame before stands.
      if (taken && page.isClosed() && !frame.png && !frame.record.geometry) break;
      taken = frame;
      replaced = frame.cutShort;
      if (navigated && frame.record.geometry) {
        // A move within the page counts as a navigation too, and leaves the same document.
        const ids = [await before, frame.record.geometry.documentId, await observe(page, 'document').catch(() => null)];
        replaced = ids.some((id) => !id || id !== ids[0]);
      }
      if (!replaced || page.isClosed()) break;
    }
  } finally {
    page.off('framenavigated', noteNavigation);
  }
  const { record, png, failures } = taken;
  if (!replaced) record.url = page.url();
  else if (record.geometry) {
    // Its picture and its geometry can be of different pages.
    Object.assign(record, { geometry: null, geometryAtMs: null, pageTimeMs: null });
    delete record.sampleTiming.geometry;
    delete record.sampleTiming.alignment;
    record.geometryError = `frame ${record.index} (${record.windowName}) geometry: ${page.isClosed() ? 'the page navigated and closed before its frame could be checked' : `another page opened while the frame was taken, ${PAGE_TRIES} times in a row`}`;
    failures.push(record.geometryError);
  }
  if (png) record.image = saveFrame(outDir, png);
  errors.push(...failures);
  frames.push(record);
}

async function takeFrame({ page, index, baseAt, scheduledMs, phase, windowIndex, windowName, captureMethod = 'interval-fallback' }) {
  const errors = [];
  let png = null;
  let cutShort = false;
  const record = {
    index,
    scheduledMs,
    phase,
    screenshotAtMs: null,
    geometryAtMs: null,
    sampleTiming: {},
    window: windowIndex,
    windowName,
    url: page.url(),
    viewport: page.viewportSize(),
    captureMethod,
    geometry: null,
    image: null,
  };
  const imageStart = clock();
  const imageAt = page.screenshot({ animations: 'allow', timeout: 5000 }).then((bytes) => {
    const imageEnd = clock();
    record.sampleTiming.image = {
      startMs: Math.max(0, Math.round(imageStart - baseAt)),
      endMs: Math.max(0, Math.round(imageEnd - baseAt)),
      estimatedAtMs: Math.max(0, Math.round((imageStart + imageEnd) / 2 - baseAt)),
      uncertaintyMs: Math.max(0, Math.round((imageEnd - imageStart) / 2)),
    };
    record.screenshotAtMs = record.sampleTiming.image.estimatedAtMs;
    png = bytes;
    record.url = page.url();
  }).catch((e) => {
    const imageEnd = clock();
    record.sampleTiming.image = {
      startMs: Math.max(0, Math.round(imageStart - baseAt)),
      endMs: Math.max(0, Math.round(imageEnd - baseAt)),
      estimatedAtMs: null,
      uncertaintyMs: null,
    };
    const message = `frame ${record.index} (${windowName}) screenshot: ${String(e.message).split('\n')[0]}`;
    record.imageError = message;
    errors.push(message);
  });
  const geometryStart = clock();
  const geometryAt = observe(page).then((result) => {
    const geometryEnd = clock();
    record.sampleTiming.geometry = {
      startMs: Math.max(0, Math.round(geometryStart - baseAt)),
      endMs: Math.max(0, Math.round(geometryEnd - baseAt)),
      estimatedAtMs: Math.max(0, Math.round((geometryStart + geometryEnd) / 2 - baseAt)),
      pageAtMs: Math.round(result.at),
      uncertaintyMs: Math.max(0, Math.round((geometryEnd - geometryStart) / 2)),
    };
    record.geometryAtMs = record.sampleTiming.geometry.estimatedAtMs;
    record.geometry = result.geometry;
    record.pageTimeMs = Math.round(result.at);
    if (result.geometry.truncatedElements) errors.push(`frame ${record.index} (${windowName}) geometry omitted ${result.geometry.truncatedElements} content elements over the 2000-element limit`);
  }).catch((e) => {
    const geometryEnd = clock();
    cutShort = pageReplaced(e);
    record.sampleTiming.geometry = {
      startMs: Math.max(0, Math.round(geometryStart - baseAt)),
      endMs: Math.max(0, Math.round(geometryEnd - baseAt)),
      estimatedAtMs: null,
      uncertaintyMs: null,
    };
    const message = `frame ${record.index} (${windowName}) geometry: ${String(e.message).split('\n')[0]}`;
    record.geometryError = message;
    errors.push(message);
  });
  await Promise.all([imageAt, geometryAt]);
  if (record.screenshotAtMs !== null && record.geometryAtMs !== null) {
    record.sampleTiming.alignment = {
      estimatedDeltaMs: record.screenshotAtMs - record.geometryAtMs,
      uncertaintyMs: record.sampleTiming.image.uncertaintyMs + record.sampleTiming.geometry.uncertaintyMs,
    };
  }
  return { record, png, failures: errors, cutShort };
}

// A picture's time and a page's first paint are rounded apart, so they are compared to the millisecond. The page before is
// still in pictures taken just ahead of the paint, so much more than that would give them to the wrong page.
const PAINT_SLACK_MS = 1;
// How far a page's clock can be from its browser's and still be taken for the same one.
const CLOCK_SLACK_MS = 100;
// How long a page waits for its browser's clock to be read.
const CLOCK_WAIT_MS = 1000;
// How long a picture waits to hear whether the newest page has painted.
const PAINT_WAIT_MS = 500;
// How long before a page's paint a picture can already show it: 8 ms was the most measured for a page that moves, and 74 ms
// for an app starting on an overloaded machine.
const EARLY_PAINT_MS = 200;
// How long the last picture before a paint waits for the one after it. If it is of the page before, there is one: the
// paint makes it, though a busy machine can be slow to send it.
const NEXT_PICTURE_WAIT_MS = 500;

/** The rows of a PNG as Chromium writes a screencast's: 8 bits to a channel, not interlaced. None for any other. */
function* pictureRows(png) {
  const data = [];
  let header;
  for (let at = 8; at < png.length;) {
    const end = at + 8 + png.readUInt32BE(at);
    const type = png.toString('latin1', at + 4, at + 8);
    if (type === 'IHDR') header = png.subarray(at + 8, end);
    if (type === 'IDAT') data.push(png.subarray(at + 8, end));
    at = end + 4;
  }
  const [depth, colorType, , , interlaced] = header.subarray(8);
  const channels = { 2: 3, 6: 4 }[colorType];
  if (depth !== 8 || !channels || interlaced) return;
  const stride = header.readUInt32BE(0) * channels;
  const rows = inflateSync(Buffer.concat(data));
  let above = Buffer.alloc(stride);
  for (let start = 0; start < rows.length; start += stride + 1) {
    const filter = rows[start];
    const row = Buffer.from(rows.subarray(start + 1, start + 1 + stride));
    for (let x = 0; filter && x < stride; x++) {
      const left = x < channels ? 0 : row[x - channels];
      const up = above[x];
      if (filter === 1) row[x] += left;
      else if (filter === 2) row[x] += up;
      else if (filter === 3) row[x] += (left + up) >> 1;
      else {
        const corner = x < channels ? 0 : above[x - channels];
        const a = Math.abs(up - corner);
        const b = Math.abs(left - corner);
        const c = Math.abs(left + up - 2 * corner);
        row[x] += a <= b && a <= c ? left : b <= c ? up : corner;
      }
    }
    yield { row, channels };
    above = row;
  }
}

/** Whether a picture is all one color, a page's background before it paints anything: white, or #121212 in a dark scheme. */
export function blankPicture(png) {
  let blank;
  for (const { row, channels } of pictureRows(png)) {
    blank ??= row[0];
    if ((blank !== 255 && blank !== 18) || row.some((value, x) => x % channels < 3 && value !== blank)) return false;
  }
  return blank !== undefined;
}

/** Whether a picture taken just before a page's paint was told of already shows that page. `before` and `after` are the pictures on either side. */
export function showsPaint({ data, before, after, paintedAt }) {
  if (!after) return !before?.data.equals(data);
  return !!before && after.at + PAINT_SLACK_MS >= paintedAt && likerNext(data, before.data, after.data);
}

/** Whether a picture looks more like the one after it than the one before it. */
export function likerNext(png, before, after) {
  const [rows, others] = [pictureRows(png), [before, after].map(pictureRows)];
  const apart = [0, 0];
  for (const { row } of rows) {
    others.forEach((other, i) => {
      const { value } = other.next();
      if (value?.row.length !== row.length) apart[i] = Infinity;
      else for (let x = 0; x < row.length; x++) apart[i] += Math.abs(row[x] - value.row[x]);
    });
  }
  return apart[1] < apart[0];
}

/**
 * The page a screencast picture shows, unless it is blank. `pages` are those the window has opened, in order; a page
 * stays on screen until the next one has painted, and one that is left before it paints is not shown. `at` is when the picture was taken and
 * `paintedAt` when a page painted, both on the wall clock. A page that was left before it could say when has only
 * `paintSeenAt`, when the browser told of its paint, which is compared with when the picture was received.
 */
export function pageShown(pages, { at, receivedAt }) {
  return pages.findLast((page) => (page.paintedAt === undefined
    ? page.paintSeenAt <= receivedAt
    : page.paintedAt <= at + PAINT_SLACK_MS));
}

/** How far another clock is ahead of ours, at the least and at the most, when it answered `now` between two of our times. */
export const clockAhead = (now, askedAt, answeredAt) => ({ least: now - answeredAt, most: now - askedAt });

/** Whether two clocks, each some way ahead of ours, can be the same one. */
export const sameClock = (a, b) => a.least <= b.most + CLOCK_SLACK_MS && b.least <= a.most + CLOCK_SLACK_MS;

/**
 * The newest page a screencast picture can show. Pictures and pages are told of by different processes, so a picture can
 * come in before the page in it, or after the page that follows. A page therefore counts from `openedAt`, when it opened;
 * one that has none, because it was left unread or came back from the back/forward cache, from when it was told of.
 */
export function newestPage(pages, { at, receivedAt }) {
  return pages.findLast((page) => page.openedAt === undefined ? page.receivedAt <= receivedAt : page.openedAt <= at);
}

/**
 * Follows the pages a window opens during a screencast, on its CDP session: a picture can wait to be read until the page
 * it shows is gone (#1100).
 */
async function followPages(page, session) {
  const pages = [];
  const pictures = [];
  // An event can come in before the frame tree does.
  let mainFrameId;
  // How far the browser's clock is ahead of ours: a browser on another machine has its own.
  let ahead = clockAhead(0, 0, 0);
  let clockRead;
  const read = async (entry, restored) => {
    for (let tries = 1; tries <= PAGE_TRIES; tries++) {
      try {
        void observe(page, 'keep').catch(() => {});
        const askedAt = Date.now();
        const { now, originAt, openedAfter, sample } = await observe(page, 'opened');
        const pageAhead = clockAhead(now, askedAt, Date.now());
        // A page that crashes meanwhile may never answer it.
        await Promise.race([clockRead, sleep(CLOCK_WAIT_MS)]);
        const { documentId } = sample.geometry;
        const at = pages.indexOf(entry);
        if (at < 0) return;
        const same = pages.findIndex((other) => other !== entry && other.documentId === documentId);
        // A page that was left at once can be answered for by a page opened after it, which answers for itself too.
        if (same >= 0 && !restored) {
          if (same > at) return;
          if (same > 0) Object.assign(pages[same], { documentId: undefined, paintedAt: undefined });
          else {
            // The first page was read before its own opening was told of, unless this one has been left since.
            if (entry === pages.at(-1)) {
              pages[0].url = entry.url;
              pages.splice(at, 1);
            }
            return;
          }
        }
        Object.assign(entry, { documentId, sample });
        // A page brought back from the back/forward cache painted long ago: it is on screen again at once.
        if (restored) entry.paintSeenAt = entry.receivedAt;
        // A page can have a clock of its own, stopped or set to another day: its times then say nothing of ours.
        if (originAt === null || !sameClock(pageAhead, ahead)) return;
        entry.originAt = originAt;
        if (restored) return;
        if (openedAfter !== null) entry.openedAt = originAt + openedAfter;
        entry.painted = observe(page, 'painted').then((paintedAt) => {
          if (entry.documentId === documentId) entry.paintedAt = originAt + paintedAt;
        }).catch(() => {});
        return;
      } catch (e) {
        if (!pageReplaced(e)) return;
      }
    }
  };
  session.on('Page.frameNavigated', ({ frame, type }) => {
    if (frame.parentId) return;
    const entry = { loaderId: frame.loaderId, url: frame.url + (frame.urlFragment ?? ''), receivedAt: clock() };
    pages.push(entry);
    entry.read = read(entry, type === 'BackForwardCacheRestore');
  });
  session.on('Page.navigatedWithinDocument', ({ frameId, url }) => {
    if (frameId === mainFrameId && pages.length) pages.at(-1).url = url;
  });
  session.on('Page.lifecycleEvent', ({ name, loaderId }) => {
    const entry = name === 'firstPaint' && pages.findLast((other) => other.loaderId === loaderId);
    if (entry) entry.paintSeenAt ??= clock();
  });
  await session.send('Page.enable');
  const { frameTree } = await session.send('Page.getFrameTree');
  mainFrameId = frameTree.frame.id;
  // A world of our own has the browser's clock, whatever the page has done to its own. A page can be left meanwhile, or be
  // too busy to answer soon, so it is asked again then. With no answer, the browser is taken to be on this machine. The
  // screencast doesn't wait for it.
  clockRead = (async () => {
    for (let tries = 1, known; tries <= PAGE_TRIES && !(known?.most - known?.least < CLOCK_SLACK_MS / 4); tries++) {
      try {
        const { executionContextId: contextId } = await session.send('Page.createIsolatedWorld', { frameId: mainFrameId });
        const askedAt = Date.now();
        const { result } = await session.send('Runtime.evaluate', { expression: 'Date.now()', contextId, returnByValue: true });
        if (!Number.isFinite(result.value)) continue;
        const heard = clockAhead(result.value, askedAt, Date.now());
        known = { least: Math.max(heard.least, known?.least ?? -Infinity), most: Math.min(heard.most, known?.most ?? Infinity) };
        ahead = known;
      } catch {}
    }
  })();
  await session.send('Page.setLifecycleEventsEnabled', { enabled: true });
  // The page on screen at the start, read once its opening could no longer be missed.
  let sample;
  for (let tries = 1; tries <= PAGE_TRIES && (tries === 1 || pages.length); tries++) {
    pages.length = 0;
    sample = (await readGeometry(page)).result;
  }
  pages.unshift({ documentId: sample.geometry.documentId, url: page.url(), paintedAt: -Infinity, receivedAt: -Infinity, sample });
  return {
    pages,
    /** Settles once every page opened so far has been read, or left. */
    read: () => Promise.all(pages.map((entry) => entry.read)),
    /** Notes a picture as it comes in: `at` is when it was taken, on the wall clock. */
    note(at, data) {
      const picture = { at, data, receivedAt: clock(), newest: pages.at(-1) };
      const later = pictures.findIndex((other) => other.at > at);
      pictures.splice(later < 0 ? pictures.length : later, 0, picture);
      return picture;
    },
    /** The page a noted picture shows. */
    async shown(picture) {
      const { at, data, receivedAt } = picture;
      const newest = newestPage(pages, picture);
      const open = () => pages.slice(0, pages.indexOf(newest) + 1 || 1);
      let shown = pageShown(open(), picture);
      const last = shown.last;
      const settled = () => pages.indexOf(newest) <= pages.indexOf(shown);
      // The browser keeps the page before on screen for a moment, and then shows the new one blank until it paints. If
      // the page before was blank too, the new one is taken once it is known to have been there.
      const blank = !settled() && blankPicture(data);
      if (blank) {
        const there = newest.sample && newest.originAt + newest.sample.at <= at;
        if (there || (last ? !blankPicture(last.data) : newest.documentId)) shown = newest;
      }
      if (!settled()) {
        const told = newest.paintedAt !== undefined || newest.paintSeenAt + PAINT_WAIT_MS < receivedAt || newest.unpaintedAt >= receivedAt;
        if (newest.painted && !told) {
          await Promise.race([newest.painted, sleep(PAINT_WAIT_MS)]);
          if (newest.paintedAt === undefined) newest.unpaintedAt = clock();
        }
        shown = pageShown(open(), picture);
      }
      // A paint is told of a few milliseconds late, more on a busy machine, so the last picture before it can already
      // show it. It is of the page it looks like: the one in the picture before it or the one after. A page that stays
      // still sends no other picture. A page that has painted and is in no picture yet keeps this
      // one, unless it was taken nearer the next one's paint: a picture can come in after a later one.
      const kept = shown.last || shown === pages[0] ? Infinity : at - shown.paintedAt;
      const next = !settled() && open().slice(pages.indexOf(shown) + 1).find((other) => other.paintedAt - at <= EARLY_PAINT_MS && !(other.paintedAt - at >= kept));
      if (next) {
        const after = () => pictures[pictures.indexOf(picture) + 1];
        for (const until = clock() + NEXT_PICTURE_WAIT_MS; !after() && clock() < until;) await sleep(10);
        const before = pictures[pictures.indexOf(picture) - 1];
        if (showsPaint({ data, before, after: after(), paintedAt: next.paintedAt })) shown = next;
      }
      shown.last = picture;
      return shown;
    },
  };
}

async function startScreencast({ page, baseAt, phase, windowIndex, windowName, frames, errors, notices, fallbackPages }) {
  let session;
  let observing = false;
  try {
    session = await page.context().newCDPSession(page);
    observing = true;
    await observe(page, 'start');
    let resolveFirstFrame;
    const firstFrame = new Promise((resolve) => { resolveFirstFrame = resolve; });
    const state = {
      page,
      session,
      active: true,
      firstTimestamp: null,
      firstReceivedAt: null,
      // The pictures of pages already left, and the furthest one's geometry is from it in time.
      left: { count: 0, furthestMs: 0 },
      pendingSnapshots: [],
      pairedSnapshot: null,
      // Each processed frame's protocol timestamp and geometry, in display order.
      paired: [],
      // Every animation-frame sample not paired with a screencast frame, so the detectors still judge it (#587).
      unpaired: [],
      windowIndex,
      processTail: Promise.resolve(),
      pending: new Set(),
      firstFrame,
      resolveFirstFrame,
    };
    const opened = await followPages(page, session);
    // The samples taken since the last read. A page that is replaced takes its own with it, but not those read before.
    const readSamples = async () => {
      for (let tries = 1; tries <= PAGE_TRIES; tries++) {
        try {
          const drained = await observe(page, 'drain');
          if (drained === null) {
            await observe(page, 'keep');
            state.pendingSnapshots.push(await observe(page, 'animationFrame'));
          } else state.pendingSnapshots.push(...drained);
          if (!state.pendingSnapshots.length) state.pendingSnapshots.push(await observe(page, 'animationFrame'));
          return;
        } catch (e) {
          if (!pageReplaced(e)) throw e;
        }
      }
    };
    session.on('Page.screencastFrame', (event) => {
      void session.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {});
      const receivedAt = clock();
      const timestamp = event.metadata?.timestamp;
      if (!state.active) {
        // Not recorded, but the last picture that was can need it to tell which page it shows.
        if (state.pending.size && Number.isFinite(timestamp)) opened.note(timestamp * 1000, Buffer.from(event.data, 'base64'));
        return;
      }
      if (!Number.isFinite(timestamp)) {
        state.active = false;
        fallbackPages.add(page);
        notices.push(`window ${windowName}: CDP screencast frame had no metadata timestamp; using the ${DEFAULT_FILMSTRIP_INTERVAL_MS} ms interval sampler`);
        state.resolveFirstFrame();
        return;
      }
      if (state.firstTimestamp === null) {
        state.firstTimestamp = timestamp;
        state.firstReceivedAt = receivedAt;
      }
      const screenshotAtMs = Math.max(0, Math.round(state.firstReceivedAt - baseAt + (timestamp - state.firstTimestamp) * 1000));
      const frame = {
        index: frames.length,
        scheduledMs: screenshotAtMs,
        phase: phase(timestamp, state.firstTimestamp, state.firstReceivedAt),
        screenshotAtMs,
        geometryAtMs: null,
        sampleTiming: {
          image: {
            startMs: screenshotAtMs,
            endMs: screenshotAtMs,
            estimatedAtMs: screenshotAtMs,
            uncertaintyMs: 0,
            protocolTimestamp: timestamp,
          },
        },
        window: windowIndex,
        windowName,
        url: opened.pages.at(-1).url,
        viewport: page.viewportSize(),
        captureMethod: 'cdp-screencast',
        captureTimestamp: timestamp,
        geometry: null,
        image: null,
        _imageData: Buffer.from(event.data, 'base64'),
      };
      const picture = opened.note(timestamp * 1000, frame._imageData);
      // Chromium encodes up to three frames at once and sends each when its encode ends, so a frame can arrive after
      // a later one (#614). It takes its place in display order among its window's frames.
      const at = frames.findIndex((other) => other.window === windowIndex && other.captureMethod === 'cdp-screencast'
        && other.captureTimestamp > timestamp);
      if (at < 0) frames.push(frame);
      else {
        frames.splice(at, 0, frame);
        for (let index = at; index < frames.length; index++) frames[index].index = index;
      }
      const geometryStart = clock();
      const work = state.processTail.then(async () => {
        await opened.read();
        await readSamples();
        await opened.read();
        const shown = await opened.shown(picture);
        // The address was noted when the picture came in, and can be of a page opened since it was taken.
        if (shown !== picture.newest) frame.url = shown.url;
        const { documentId } = shown;
        if (!documentId) throw new Error('the page in the picture was left before its geometry could be read');
        const current = state.pendingSnapshots.at(-1)?.geometry.documentId === documentId;
        // The page's clock when a picture was taken: a page that opened during the screencast says when its clock began.
        // The first page's is set by the latest sample its first picture finds.
        shown.clock ??= shown.originAt === undefined
          ? { timestamp, pageAt: Math.max(shown.sample.at, ...state.pendingSnapshots.filter((sample) => sample.geometry.documentId === documentId).map((sample) => sample.at)) }
          : { timestamp: 0, pageAt: -shown.originAt };
        const targetPageAt = shown.clock.pageAt + (timestamp - shown.clock.timestamp) * 1000;
        // A frame that arrived after a later one is paired between its neighbours in display order (#614).
        const next = state.paired.findIndex((paired) => paired.timestamp > timestamp);
        let result;
        if (next >= 0 && state.paired[next].sample.geometry.documentId === documentId) {
          const late = pairLateScreencastFrame(state.unpaired, state.paired[next - 1]?.sample ?? null, state.paired[next].sample, targetPageAt);
          result = late.result;
          state.unpaired = late.unpaired;
        } else if (next < 0 && current) {
          const paired = pairScreencastGeometry(state.pendingSnapshots, state.pairedSnapshot, targetPageAt);
          result = paired.result;
          state.unpaired.push(...paired.unpaired);
          state.pendingSnapshots = paired.remaining;
          state.pairedSnapshot = result;
        } else {
          // The picture shows a page that has been left, or one with no sample since the last read: of the samples read
          // from that page, it takes the one drawn nearest it.
          result = [shown.sample, ...state.paired.map(({ sample }) => sample), ...state.unpaired, ...state.pendingSnapshots]
            .filter((sample) => sample.geometry.documentId === documentId)
            .reduce((nearest, sample) => (Math.abs(sample.at - targetPageAt) < Math.abs(nearest.at - targetPageAt) ? sample : nearest));
          const others = (sample) => sample !== result;
          state.unpaired = state.unpaired.filter(others);
          state.pendingSnapshots = state.pendingSnapshots.filter(others);
          if (next < 0) state.pairedSnapshot = result;
          if (shown !== opened.pages.at(-1)) {
            state.left.count++;
            state.left.furthestMs = Math.max(state.left.furthestMs, Math.round(Math.abs(result.at - targetPageAt)));
          }
        }
        state.paired.splice(next < 0 ? state.paired.length : next, 0, { timestamp, sample: result });
        const geometryEnd = clock();
        frame.geometryAtMs = Math.max(0, Math.round(frame.screenshotAtMs + result.at - targetPageAt));
        frame.sampleTiming.geometry = {
          startMs: Math.max(0, Math.round(geometryStart - baseAt)),
          endMs: Math.max(0, Math.round(geometryEnd - baseAt)),
          estimatedAtMs: frame.geometryAtMs,
          pageAtMs: Math.round(result.at),
          uncertaintyMs: Math.max(0, Math.round((geometryEnd - geometryStart) / 2)),
        };
        frame.pageTimeMs = Math.round(result.at);
        frame.geometry = result.geometry;
        frame.sampleTiming.alignment = {
          estimatedDeltaMs: frame.screenshotAtMs - frame.geometryAtMs,
          uncertaintyMs: frame.sampleTiming.geometry.uncertaintyMs + Math.round(Math.abs(result.at - targetPageAt)),
        };
        if (result.geometry.truncatedElements) errors.push(`frame ${frame.index} (${windowName}) geometry omitted ${result.geometry.truncatedElements} content elements over the 2000-element limit`);
      }).catch((e) => {
        const message = `frame ${frame.index} (${windowName}) geometry: ${String(e.message).split('\n')[0]}`;
        frame.geometryError = message;
        errors.push(message);
      }).finally(state.resolveFirstFrame);
      state.processTail = work;
      state.pending.add(work);
      void work.finally(() => state.pending.delete(work));
    });
    await session.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
    return state;
  } catch (e) {
    // Stop only the sampler this call started: without a CDP session (WebKit) the page's sampler belongs to the
    // interval fallback, and stopping it would also pull every sample so far across the protocol mid-transition.
    if (observing) await observe(page, 'stop').catch(() => {});
    await session?.detach().catch(() => {});
    fallbackPages.add(page);
    notices.push(`window ${windowName}: CDP screencast unavailable (${String(e.message).split('\n')[0]}); using the ${DEFAULT_FILMSTRIP_INTERVAL_MS} ms interval sampler`);
    return null;
  }
}

async function stopScreencast(state) {
  if (!state) return;
  state.active = false;
  // The last picture can be waiting for the one after it, so the pictures keep coming until it is placed.
  await Promise.all(state.pending);
  await state.session.send('Page.stopScreencast').catch(() => {});
  const rest = await observe(state.page, 'stopChanged').catch(() => null);
  state.unpaired.push(...state.pendingSnapshots.splice(0), ...(rest?.samples ?? []));
  state.sampleTimes = rest?.times ?? [];
  await state.session.detach().catch(() => {});
}

/**
 * Picks the geometry a screencast frame shows: of the samples not yet paired, and the one the previous frame was paired
 * with, the one drawn nearest `targetPageAt` (the frame's time on the page's clock; the earlier on a tie). A frame can
 * arrive when the page's main thread has drawn nothing since the previous frame (a compositor animation keeps going
 * while it is busy), and then the only new sample is from after the frame: that frame shows the previous geometry, not
 * geometry drawn long after it (#599). Samples are ordered by when the page drew them and never paired out of that
 * order. Returns the pick, the samples drawn before it that no frame will take, and those left for later frames.
 */
export function pairScreencastGeometry(pending, previous, targetPageAt) {
  const documentId = pending.length ? pending.at(-1).geometry.documentId : previous?.geometry.documentId;
  const since = previous?.geometry.documentId === documentId ? previous : null;
  const same = pending.filter((sample) => sample.geometry.documentId === documentId).sort((a, b) => a.at - b.at);
  const candidates = [...(since ? [since] : []), ...same.filter((sample) => !since || sample.at >= since.at)];
  let result = candidates[0];
  for (const candidate of candidates) {
    if (Math.abs(candidate.at - targetPageAt) < Math.abs(result.at - targetPageAt)) result = candidate;
  }
  return {
    result,
    unpaired: [
      ...pending.filter((sample) => sample.geometry.documentId !== documentId),
      ...same.filter((sample) => sample !== result && (sample.at < result.at || (since && sample.at < since.at))),
    ],
    remaining: same.filter((sample) => sample !== result && sample.at >= result.at && (!since || sample.at >= since.at)),
  };
}

/**
 * Picks the geometry a screencast frame shows when it arrived after a later frame (#614): Chromium encodes up to three
 * frames at once and sends each when its encode ends. By then the frames either side of it in display order are paired
 * (`before` is null for the first frame), and the samples drawn between them are in `unpaired`. Of those and the
 * neighbours' geometry, the pick is the one drawn nearest `targetPageAt` (the earlier on a tie), so pairing stays in
 * drawing order. Returns the pick and the samples still unpaired.
 */
export function pairLateScreencastFrame(unpaired, before, after, targetPageAt) {
  const documentId = after.geometry.documentId;
  const since = before?.geometry.documentId === documentId ? before : null;
  const between = unpaired.filter((sample) => sample.geometry.documentId === documentId
    && sample.at <= after.at && (!since || sample.at >= since.at)).sort((a, b) => a.at - b.at);
  let result = since ?? between[0] ?? after;
  for (const candidate of [...between, after]) {
    if (Math.abs(candidate.at - targetPageAt) < Math.abs(result.at - targetPageAt)) result = candidate;
  }
  return { result, unpaired: unpaired.filter((sample) => sample !== result) };
}

/**
 * Places animation-frame samples that no screencast frame was paired with on the filmstrip's clock. Each takes the
 * page-to-filmstrip offset of the nearest timed geometry of its window and document (a frame, the settle point or the
 * endpoint); a sample with none is dropped, since it can't be ordered. Samples drawn after the action ended are post-settle.
 */
export function timeUnpairedSamples(samples, anchors, actionDoneMs) {
  const out = [];
  for (const sample of samples) {
    const documentId = sample.geometry?.documentId;
    let nearest;
    for (const anchor of anchors) {
      if (anchor.window !== sample.window || anchor.documentId !== documentId) continue;
      if (!nearest || Math.abs(anchor.pageTimeMs - sample.at) < Math.abs(nearest.pageTimeMs - sample.at)) nearest = anchor;
    }
    if (!nearest) continue;
    const atMs = Math.max(0, Math.round(sample.at + nearest.atMs - nearest.pageTimeMs));
    out.push({
      atMs,
      pageTimeMs: Math.round(sample.at),
      phase: actionDoneMs !== null && atMs >= actionDoneMs ? 'post-settle' : 'transition',
      window: sample.window,
      geometry: sample.geometry,
    });
  }
  return out.sort((a, b) => a.atMs - b.atMs);
}

/**
 * For each window's document, the one timed geometry whose place on the filmstrip's clock is surest. A read is timed at
 * the middle of its round trip, so one a held main thread kept waiting is placed well before the page answered it.
 * Samples timed by that read land inside the hold, and an interval in which the page drew nothing counted as captured.
 */
export function surestAnchors(anchors) {
  const surest = new Map();
  for (const anchor of anchors) {
    const key = `${anchor.window}\u0000${anchor.documentId}`;
    const known = surest.get(key);
    if (!known || (anchor.uncertaintyMs ?? Infinity) < (known.uncertaintyMs ?? Infinity)) surest.set(key, anchor);
  }
  return [...surest.values()];
}

/**
 * Settles the scheduled intervals no screenshot was taken in. Each names the windows the interval sampler was capturing
 * then. An interval counts as captured when the page's own animation-frame sampler took geometry in it for every one of
 * those windows (#587): the detectors judge that geometry, though no image shows it. Only an interval neither covers
 * is missed.
 */
export function settleMissedIntervals(intervals, samples) {
  let missed = 0;
  let sampleOnly = 0;
  const missedIntervals = [];
  for (const interval of intervals) {
    const windows = interval.windows.filter((window) => !samples.some((sample) => sample.window === window
      && sample.atMs >= interval.fromMs && sample.atMs < interval.toMs));
    if (windows.length) {
      missed++;
      missedIntervals.push({ ...interval, windows });
    } else sampleOnly++;
  }
  return { missed, sampleOnly, missedIntervals };
}

export function missedIntervalNotices(intervals, samples, windowNames) {
  const stretches = [];
  for (const interval of intervals) {
    const previous = stretches.at(-1);
    if (previous && previous.toMs === interval.fromMs && previous.windows.length === interval.windows.length
      && previous.windows.every((window) => interval.windows.includes(window))) {
      previous.toMs = interval.toMs;
      previous.count++;
    } else stretches.push({ ...interval, count: 1 });
  }
  return stretches.map((interval) => {
    const windows = interval.windows.map((window) => {
      const inWindow = samples.filter((sample) => sample.window === window);
      const before = inWindow.filter((sample) => sample.atMs < interval.fromMs).at(-1);
      const after = inWindow.find((sample) => sample.atMs >= interval.toMs);
      const name = windowNames.get(window) || `window-${window + 1}`;
      return `${name}: no sample; nearest before ${before ? `${before.atMs} ms` : 'none'}, after ${after ? `${after.atMs} ms` : 'none'}`;
    });
    const count = interval.count > 1 ? ` (${interval.count} intervals)` : '';
    return `scheduled frame interval${interval.count > 1 ? 's' : ''} [${interval.fromMs}, ${interval.toMs}) ms missed${count}; ${windows.join('; ')}`;
  });
}

/**
 * The longest stretch, in any one window, between two geometry samples, on the page's own clock (a document has its
 * own). A change on screen for less time than that can fall between samples and be missed: the page draws no frame while
 * its main thread is held, and a WebKit screenshot holds the page's frames for up to 100 ms on a busy runner (#595).
 * Only a stretch that ends at or after `sinceMs` (the filmstrip's clock) counts; `fromMs` is when it began.
 */
export function longestSampleGap(samples, sinceMs = -Infinity) {
  const groups = new Map();
  for (const sample of samples) {
    const key = `${sample.window}\u0000${sample.documentId}`;
    groups.set(key, [...(groups.get(key) ?? []), sample]);
  }
  let longest = null;
  for (const group of groups.values()) {
    group.sort((a, b) => a.pageTimeMs - b.pageTimeMs);
    for (let i = 1; i < group.length; i++) {
      if (group[i].atMs < sinceMs) continue;
      const gapMs = group[i].pageTimeMs - group[i - 1].pageTimeMs;
      if (!longest || gapMs > longest.gapMs) longest = { window: group[i].window, fromMs: group[i - 1].atMs, gapMs };
    }
  }
  return longest;
}

function retainFindingImages(record, findings, outDir) {
  const required = new Set();
  for (const finding of findings) {
    if (finding.pass || !Number.isInteger(finding.frame)) continue;
    const frame = record.frames.find((item) => item.index === finding.frame && item.windowName === finding.window);
    if (!frame) continue;
    const peers = record.frames.filter((item) => item.window === frame.window).sort((a, b) => a.index - b.index);
    const index = peers.indexOf(frame);
    for (const peer of peers.slice(Math.max(0, index - 1), index + 2)) required.add(peer.index);
  }
  const outDirPath = path.resolve(outDir);
  const retainedImages = retainedFrameImagesByOutDir.get(outDirPath) ?? new Set();
  retainedFrameImagesByOutDir.set(outDirPath, retainedImages);
  const unusedImages = new Set();
  for (const frame of record.frames) {
    frame.imageRequired = required.has(frame.index);
    if (frame._imageData && frame.imageRequired) frame.image = saveFrame(outDir, frame._imageData);
    if (frame.imageRequired && frame.image) retainedImages.add(path.resolve(outDirPath, frame.image));
    if (!frame.imageRequired) {
      if (frame.image) unusedImages.add(path.resolve(outDirPath, frame.image));
      delete frame.image;
    }
    delete frame._imageData;
  }
  for (const image of unusedImages) {
    if (!retainedImages.has(image)) fs.rmSync(image, { force: true });
  }
}

export async function beginFilmstrip({ page, browser, outDir, step, action, intervalMs = DEFAULT_FILMSTRIP_INTERVAL_MS, observationMs = DEFAULT_FILMSTRIP_OBSERVATION_MS, maxWindowMs = MAX_FILMSTRIP_WINDOW_MS }) {
  const context = page.context();
  const record = {
    step,
    observedAt: new Date().toISOString(),
    intervalMs,
    requestedObservationMs: observationMs,
    maxWindowMs,
    requestedPostSettleMs: observationMs,
    captureMethod: null,
    notices: [],
    frames: [],
    settleGeometry: [],
    endpoints: [],
    errors: [],
    missedIntervals: 0,
    sampleOnlyIntervals: 0,
    truncated: false,
    observationWindowMs: 0,
  };
  const indices = new WeakMap([[page, 0]]);
  const windowNames = new Map();
  let nextIndex = 1;
  const pages = () => context.pages().filter((p) => !p.isClosed()).map((p) => {
    if (!indices.has(p)) indices.set(p, nextIndex++);
    return p;
  });
  const baseAt = clock();
  let actionDone = false;
  let actionDoneAt = null;
  const fallbackPages = new WeakSet();
  const streams = new Map();
  const attaching = new Set();
  const attachPage = async (p) => {
    if (streams.has(p)) return streams.get(p);
    const index = indices.get(p);
    const windowName = await stableWindowName(p, index);
    windowNames.set(index, windowName);
    const state = await startScreencast({
      page: p, baseAt, phase: (timestamp, firstTimestamp, firstReceivedAt) =>
        phaseForScreencastFrame({ timestamp, firstTimestamp, firstReceivedAt, actionDoneAt }),
      windowIndex: index, windowName, frames: record.frames, errors: record.errors,
      notices: record.notices, fallbackPages,
    });
    streams.set(p, state);
    return state;
  };
  const watchPage = (p) => {
    if (!indices.has(p)) indices.set(p, nextIndex++);
    const task = attachPage(p);
    attaching.add(task);
    void task.finally(() => attaching.delete(task));
  };
  // A page without a screencast still runs the page's own animation-frame geometry, so what it draws between interval
  // screenshots is judged too (#587). A screencast stream owns its page's sampler.
  // The sampler goes with its document, so each document the page opens during the step gets its own (#1093): without
  // one, nothing was sampled between screenshots after a navigation. A move within the document keeps the one it has.
  const pageSamplers = new Map();
  const taken = [];
  const resample = (frame) => { if (!frame.parentFrame()) void observe(frame.page(), 'keep').catch(() => {}); };
  const sampleFallbackPage = async (p) => {
    if (!fallbackPages.has(p) || streams.get(p) || pageSamplers.has(p)) return;
    pageSamplers.set(p, null);
    p.on('framenavigated', resample);
    // A step that failed partway can have left its own running.
    followers.get(p)?.();
    await observe(p, 'start').catch(() => {});
    const window = indices.get(p);
    pageSamplers.set(p, followSampler(p, (some) => taken.push({ ...some, window, receivedAtMs: clock() - baseAt })));
  };
  for (const p of pages()) watchPage(p);
  context.on('page', watchPage);
  await Promise.all([...attaching]);
  await Promise.all([...streams.values()].filter(Boolean).map((state) => Promise.race([state.firstFrame, sleep(250)])));
  const initialPages = pages();
  let calibrationMs = 0;
  const calibrated = new WeakSet();
  for (const p of initialPages) {
    if (!fallbackPages.has(p)) continue;
    calibrated.add(p);
    await sampleFallbackPage(p);
    const sampledAt = clock();
    const index = indices.get(p);
    await takeSample({ page: p, outDir, baseAt, scheduledMs: 0, phase: 'start', windowIndex: index, windowName: await stableWindowName(p, index), frames: record.frames, errors: record.errors });
    let cost = clock() - sampledAt;
    // The first capture of a page is cold, so one that already exceeds the interval is timed again, and the cheaper of the two is the cost. A page that is truly slow stays slow on the second.
    if (cost > intervalMs) {
      const again = clock();
      await takeSample({ page: p, outDir, baseAt, scheduledMs: 0, phase: 'start', windowIndex: index, windowName: await stableWindowName(p, index), frames: [], errors: [] });
      cost = Math.min(cost, clock() - again);
    }
    calibrationMs += cost;
  }
  // A screenshot slower than the interval (WebKit's, with no screencast) can't be sampled that often (the cost of one slot is every fallback page's capture in turn); the strip is as dense as one capture allows, in whole intervals.
  // A capture that then runs longer than that is a stall, and still leaves the strip incomplete.
  const spacing = () => Math.max(intervalMs, Math.ceil((calibrationMs * 1.25) / intervalMs) * intervalMs);
  let slotMs = spacing();
  const spacingNotice = (n) => n.startsWith('captures take about ');
  const noteSpacing = () => {
    record.effectiveIntervalMs = slotMs;
    const old = record.notices.findIndex(spacingNotice);
    if (old >= 0) record.notices.splice(old, 1);
    if (slotMs > intervalMs) record.notices.push(`captures take about ${Math.round(calibrationMs)} ms, so frames are sampled every ${slotMs} ms rather than every ${intervalMs} ms`);
  };
  noteSpacing();
  // One window's capture in a slot. A window that joins the strip after it was spaced (a popup opened during the step)
  // is timed as the first ones were, and the slots widen to fit every window's capture: spaced for one window, two
  // windows' captures overran their slot, and a skipped slot could leave an interval with nothing captured (#607).
  const captureSlot = async (p, scheduledMs, phase) => {
    const index = indices.get(p);
    await sampleFallbackPage(p);
    const sampledAt = clock();
    await takeSample({ page: p, outDir, baseAt, scheduledMs, phase, windowIndex: index, windowName: await stableWindowName(p, index), frames: record.frames, errors: record.errors });
    if (calibrated.has(p)) return;
    calibrated.add(p);
    let cost = clock() - sampledAt;
    if (cost > intervalMs) {
      const again = clock();
      await takeSample({ page: p, outDir, baseAt, scheduledMs, phase, windowIndex: index, windowName: await stableWindowName(p, index), frames: [], errors: [] });
      cost = Math.min(cost, clock() - again);
    }
    calibrationMs += cost;
  };
  // After a slot is captured: if the slots must widen, the next one is a whole new slot after this one.
  const respace = (origin, slot) => {
    const wider = spacing();
    if (wider <= slotMs) return { origin, slot: slot + 1 };
    const at = origin + slot * slotMs;
    slotMs = wider;
    noteSpacing();
    return { origin: at, slot: 1 };
  };
  // Each scheduled interval no screenshot was taken in, and the windows it was capturing; settled once the page
  // samplers' geometry is in.
  const uncaptured = [];
  const noteUncaptured = (from, due, intervalPages) => {
    if (!intervalPages.length) return;
    const windows = intervalPages.map((p) => indices.get(p));
    for (let k = due.slot - due.missed; k < due.slot; k++) {
      uncaptured.push({ fromMs: Math.round(from - baseAt + k * slotMs), toMs: Math.round(from - baseAt + (k + 1) * slotMs), windows });
    }
  };
  const start = clock();
  const captureWindow = Math.max(slotMs, maxWindowMs);
  let actionResult;
  let actionError;
  // An action may say when, on a page's own clock, it settled (web.mjs's settle): a busy test process can learn of it
  // late, and then a change the page drew after it settled would count as part of the transition (#606).
  let pageSettled = null;
  const markSettled = (p, mark) => { if (Number.isFinite(mark?.at)) pageSettled = { page: p, ...mark }; };
  const actionWork = Promise.resolve().then(() => action({ settled: markSettled })).then((value) => { actionResult = value; }, (e) => { actionError = e; }).finally(() => {
    actionDoneAt = clock();
    actionDone = true;
  });
  let slot = 1;
  let origin = start;
  while (!actionDone && clock() - start < captureWindow) {
    const due = await waitForFilmstripSlot(origin, slot, slotMs);
    if (actionDone || due.at - start >= captureWindow) break;
    const intervalPages = pages().filter((p) => fallbackPages.has(p));
    noteUncaptured(origin, due, intervalPages);
    slot = due.slot;
    for (const p of intervalPages) await captureSlot(p, Math.round(origin - start) + slot * slotMs, 'transition');
    ({ origin, slot } = respace(origin, slot));
  }
  record.transitionWindowMs = Math.max(0, Math.round(Math.min(clock(), start + captureWindow) - start));
  record.truncated = !actionDone && clock() - start >= captureWindow;
  await actionWork;
  if (record.truncated) record.errors.push(`transition sampling stopped at ${record.transitionWindowMs} ms before the transition settled`);
  if (actionError) {
    record.transitionError = String(actionError.message ?? actionError).split('\n')[0];
    record.errors.push(`transition failed: ${record.transitionError}`);
  }
  const postStart = clock();
  for (const p of pages()) {
    const index = indices.get(p);
    try {
      const { result, startAt: sampleStart, endAt: sampleEnd, url } = await readGeometry(p);
      const atMs = Math.round((sampleStart + sampleEnd) / 2 - baseAt);
      record.settleGeometry.push({
        atMs, pageTimeMs: Math.round(result.at), window: index,
        windowName: await stableWindowName(p, index), url, geometry: result.geometry,
        sampleTiming: {
          startMs: Math.max(0, Math.round(sampleStart - baseAt)),
          endMs: Math.max(0, Math.round(sampleEnd - baseAt)),
          estimatedAtMs: atMs,
          pageAtMs: Math.round(result.at),
          uncertaintyMs: Math.max(0, Math.round((sampleEnd - sampleStart) / 2)),
        },
      });
    } catch (e) {
      record.errors.push(`post-settle geometry (window-${index + 1}): ${String(e.message).split('\n')[0]}`);
    }
    if (fallbackPages.has(p)) await captureSlot(p, Math.round(postStart - start), 'post-settle');
  }
  // The settle point: when the action ended, or earlier if a page said it settled before the process learned of it.
  // The page's time is put on the filmstrip's clock by the settle read of the same page and document, at the late end
  // of that read's uncertainty, so the settle point is never placed before the page settled.
  let settleMs = actionDoneAt === null ? null : actionDoneAt - baseAt;
  const settleRead = pageSettled && record.settleGeometry.find((o) => o.window === indices.get(pageSettled.page)
    && o.geometry?.documentId === pageSettled.documentId && Number.isFinite(o.pageTimeMs));
  if (settleMs !== null && settleRead) {
    const onPage = pageSettled.at + settleRead.atMs - settleRead.pageTimeMs + settleRead.sampleTiming.uncertaintyMs;
    if (onPage < settleMs) settleMs = Math.max(0, onPage);
  }
  let { origin: postOrigin, slot: postSlot } = respace(postStart, 0);
  while (clock() - postStart < observationMs) {
    const due = await waitForFilmstripSlot(postOrigin, postSlot, slotMs);
    if (due.at - postStart >= observationMs) break;
    const intervalPages = pages().filter((p) => fallbackPages.has(p));
    noteUncaptured(postOrigin, due, intervalPages);
    postSlot = due.slot;
    for (const p of intervalPages) await captureSlot(p, Math.round(postOrigin - start) + postSlot * slotMs, 'post-settle');
    ({ origin: postOrigin, slot: postSlot } = respace(postOrigin, postSlot));
  }
  for (const p of pages()) {
    const index = indices.get(p);
    try {
      const { result, startAt: sampleStart, endAt: sampleEnd, url } = await readGeometry(p);
      const observedAtMs = Math.round((sampleStart + sampleEnd) / 2 - baseAt);
      record.endpoints.push({
        atMs: observedAtMs,
        pageTimeMs: Math.round(result.at),
        window: index,
        windowName: await stableWindowName(p, index),
        url,
        geometry: result.geometry,
        sampleTiming: {
          startMs: Math.max(0, Math.round(sampleStart - baseAt)),
          endMs: Math.max(0, Math.round(sampleEnd - baseAt)),
          estimatedAtMs: observedAtMs,
          pageAtMs: Math.round(result.at),
          uncertaintyMs: Math.max(0, Math.round((sampleEnd - sampleStart) / 2)),
        },
      });
    } catch (e) {
      record.errors.push(`endpoint geometry (window-${index + 1}): ${String(e.message).split('\n')[0]}`);
    }
  }
  await Promise.all([...attaching]);
  context.off('page', watchPage);
  await Promise.all([...streams.values()].map(stopScreencast));
  for (const state of streams.values()) {
    if (!state?.left.count) continue;
    const { count, furthestMs } = state.left;
    record.notices.push(`${count} picture${count === 1 ? '' : 's'} of a page that had been left by the time ${count === 1 ? 'it was' : 'they were'} read: the geometry is the nearest already read from that page, up to ${furthestMs} ms from the picture`);
  }
  // A frame from the settle point on is post-settle, though it came in before the action ended.
  for (const frame of record.frames) {
    if (settleMs !== null && frame.phase === 'transition' && frame.screenshotAtMs >= settleMs) frame.phase = 'post-settle';
  }
  const anchors = [
    ...record.frames.map((f) => ({ window: f.window, documentId: f.geometry?.documentId, atMs: f.geometryAtMs, pageTimeMs: f.pageTimeMs, sampleTiming: f.sampleTiming.geometry })),
    ...record.settleGeometry, ...record.endpoints,
  ].map((o) => ({ window: o.window, documentId: o.documentId ?? o.geometry?.documentId, atMs: o.atMs, pageTimeMs: o.pageTimeMs, uncertaintyMs: o.sampleTiming?.uncertaintyMs }))
    .filter((o) => Number.isFinite(o.atMs) && Number.isFinite(o.pageTimeMs));
  const unpaired = [...streams.values()].filter(Boolean).flatMap((state) => state.unpaired.map((sample) => ({ ...sample, window: state.windowIndex })));
  const sampledTimes = [];
  await Promise.all([...pageSamplers].map(async ([p, stop]) => {
    p.off('framenavigated', resample);
    await stop?.();
  }));
  const sampledPages = new Map();
  // A document left before any other read of it is timed by the samples that came in soonest.
  const soonest = new Map();
  for (const { samples, times, now, url, window, receivedAtMs } of taken) {
    for (const sample of samples) unpaired.push({ ...sample, window });
    for (const { at, documentId } of times) sampledTimes.push({ at, window, geometry: { documentId } });
    const documentId = times[0]?.documentId;
    if (!documentId) continue;
    sampledPages.set(documentId, url);
    const known = soonest.get(documentId);
    if (!known || receivedAtMs - now < known.atMs - known.pageTimeMs) soonest.set(documentId, { window, documentId, atMs: receivedAtMs, pageTimeMs: now });
  }
  for (const [documentId, anchor] of soonest) {
    if (!anchors.some((other) => other.window === anchor.window && other.documentId === documentId)) anchors.push(anchor);
  }
  const timedSamples = timeUnpairedSamples(sampledTimes, surestAnchors(anchors), null);
  const settled = settleMissedIntervals(uncaptured, timedSamples);
  record.missedIntervals = settled.missed;
  record.sampleOnlyIntervals = settled.sampleOnly;
  record.notices.push(...missedIntervalNotices(settled.missedIntervals, timedSamples, windowNames));
  if (settled.sampleOnly) {
    record.notices.push(`${settled.sampleOnly} scheduled frame interval${settled.sampleOnly === 1 ? '' : 's'} got no screenshot, only the page's animation-frame geometry, which the detectors judged; no frame image shows that time`);
  }
  // Judged with the frames, but kept out of report.json: a full geometry for every frame the page drew would swamp it.
  Object.defineProperty(record, 'geometrySamples', {
    value: timeUnpairedSamples(unpaired, anchors, settleMs),
    enumerable: false, writable: true, configurable: true,
  });
  // The address of each page sampled, for a finding in one that no screenshot was taken of.
  Object.defineProperty(record, 'sampledPages', { value: sampledPages, enumerable: false, writable: true, configurable: true });
  // Every geometry sample: each frame's, those judged between frames, and the repeats a sampler didn't send. A stretch
  // without one counts if it ran into the action.
  const screencastTimes = [...streams.values()].filter(Boolean)
    .flatMap((state) => (state.sampleTimes ?? []).map(({ at, documentId }) => ({ at, window: state.windowIndex, geometry: { documentId } })));
  const onPageClock = (sample) => ({ window: sample.window, documentId: sample.geometry?.documentId, pageTimeMs: sample.pageTimeMs, atMs: sample.atMs });
  const gap = longestSampleGap([
    ...record.frames.filter((frame) => frame.geometry).map((frame) => onPageClock({ ...frame, atMs: frame.geometryAtMs })),
    ...record.geometrySamples.map(onPageClock),
    ...timeUnpairedSamples([...sampledTimes, ...screencastTimes], anchors, null).map(onPageClock),
  ].filter((sample) => Number.isFinite(sample.pageTimeMs) && Number.isFinite(sample.atMs)), start - baseAt);
  record.longestSampleGapMs = gap ? Math.round(gap.gapMs) : null;
  if (gap && gap.gapMs > intervalMs) {
    const windowName = record.frames.find((frame) => frame.window === gap.window)?.windowName ?? `window-${gap.window + 1}`;
    record.notices.push(`window ${windowName}: no geometry was sampled for ${record.longestSampleGapMs} ms from ${Math.round(gap.fromMs)} ms (the page drew no frame, or its main thread was held); a change on screen for less time than that can fall between samples, so one shorter than that can be missed`);
  }
  const methods = new Set(record.frames.map((frame) => frame.captureMethod));
  record.captureMethod = methods.size > 1 ? 'mixed' : methods.values().next().value ?? 'interval-fallback';
  record.postSettleWindowMs = Math.max(0, Math.round(clock() - postStart));
  record.observationWindowMs = Math.max(0, Math.round(clock() - baseAt));
  if (record.missedIntervals) {
    record.errors.push(`${record.missedIntervals} scheduled frame interval${record.missedIntervals === 1 ? '' : 's'} missed`);
  }
  const sheetFrames = record.frames.filter((f) => f.image || f._imageData);
  if (sheetFrames.length) {
    try {
      record.contactSheet = await makeContactSheet(browser, outDir, sheetFrames);
    } catch (e) {
      record.errors.push(`contact sheet: ${String(e.message).split('\n')[0]}`);
    }
  }
  record.complete = record.errors.length === 0 && !record.truncated && record.frames.length > 0 && record.frames.every((f) => f.geometry) && record.endpoints.length > 0 && !!record.contactSheet;
  record.completedAt = new Date().toISOString();
  const findings = analyzeFilmstrip(record, { intervalMs: record.effectiveIntervalMs ?? intervalMs });
  retainFindingImages(record, findings, outDir);
  return { record, findings, transitionError: actionError, transitionResult: actionResult };
}

export async function captureTransition({ page, browser, outDir, step, action, intervalMs = DEFAULT_FILMSTRIP_INTERVAL_MS, observationMs = DEFAULT_FILMSTRIP_OBSERVATION_MS, maxWindowMs = MAX_FILMSTRIP_WINDOW_MS }) {
  return beginFilmstrip({ page, browser, outDir, step, action, intervalMs, observationMs, maxWindowMs });
}

function frameFinding(kind, element, frame, measured, threshold, fix, extra = {}) {
  const actual = frame?.geometry?.elements?.find((x) => x.key === element?.key);
  return {
    check: 'filmstrip',
    pass: false,
    detector: kind,
    measured: frame?.unseen ? `${measured} (on ${frame.unseen}, which no screenshot was taken of)` : measured,
    threshold,
    selector: element?.selector,
    label: element?.label ? `${kind}: ${element.label}` : kind,
    fix,
    frame: frame?.index,
    ...(Number.isFinite(frame?.screenshotAtMs) ? { frameAtMs: frame.screenshotAtMs } : {}),
    window: frame?.windowName,
    _frameImage: frame?.image,
    box: actual?.rect ?? element?.rect,
    ...extra,
  };
}

export function analyzeFilmstrip(strip, { intervalMs = DEFAULT_FILMSTRIP_INTERVAL_MS } = {}) {
  const issues = new Map();
  const byWindow = new Map();
  const add = (kind, finding) => { if (!issues.has(kind)) issues.set(kind, finding); };
  // Geometry sampled without a frame of its own (between screencast frames, at the settle point or the endpoint) is
  // judged like any frame's; its finding names the nearest frame (the earlier on a tie) for what a person saw.
  const frameFor = (observation, window) => {
    if (observation?.frame) return observation.frame;
    const documentId = observation?.documentId ?? observation?.geometry?.documentId;
    const candidates = strip.frames.filter((frame) => frame.window === window
      && Number.isFinite(frame.screenshotAtMs)
      && (!documentId || frame.geometry?.documentId === documentId));
    const nearest = candidates.sort((a, b) => Math.abs(a.screenshotAtMs - observation.atMs) - Math.abs(b.screenshotAtMs - observation.atMs)
      || a.screenshotAtMs - b.screenshotAtMs)[0];
    if (nearest || !strip.sampledPages?.has(documentId)) return nearest;
    return { unseen: strip.sampledPages.get(documentId), windowName: strip.frames.find((frame) => frame.window === window)?.windowName };
  };
  const sampledAt = (observation) => (observation && !observation.frame && Number.isFinite(observation.atMs) ? { sampleAtMs: observation.atMs } : {});
  const makeFinding = (kind, item, observation, measured, threshold, fix, extra) =>
    frameFinding(kind, item, frameFor(observation, observation?.window), measured, threshold, fix, { ...sampledAt(observation), ...extra });

  for (const frame of strip.frames) {
    if (!frame.geometry) continue;
    const list = byWindow.get(frame.window) ?? [];
    list.push({ ...frame.geometry, frame, atMs: frame.geometryAtMs, phase: frame.phase, window: frame.window });
    byWindow.set(frame.window, list);
  }
  for (const sample of strip.geometrySamples ?? []) {
    if (!sample.geometry) continue;
    const list = byWindow.get(sample.window) ?? [];
    list.push({ ...sample.geometry, atMs: sample.atMs, phase: sample.phase, window: sample.window });
    byWindow.set(sample.window, list);
  }
  for (const sample of strip.settleGeometry ?? []) {
    const list = byWindow.get(sample.window) ?? [];
    list.push({ ...sample.geometry, atMs: sample.atMs, phase: 'settle', window: sample.window });
    byWindow.set(sample.window, list);
  }
  for (const endpoint of strip.endpoints) {
    const list = byWindow.get(endpoint.window) ?? [];
    list.push({ ...endpoint.geometry, endpoint: true, atMs: endpoint.atMs, phase: 'endpoint', window: endpoint.window });
    byWindow.set(endpoint.window, list);
  }
  for (const observations of byWindow.values()) observations.sort((a, b) => a.atMs - b.atMs);

  const comparableWindows = [...byWindow.entries()].flatMap(([window, observations]) => {
    const documents = new Map();
    for (const observation of observations) {
      const group = documents.get(observation.documentId) ?? [];
      group.push(observation);
      documents.set(observation.documentId, group);
    }
    return [...documents.values()].filter((group) => group.length >= 2).map((group) => ({ window, observations: group }));
  });
  const captureIncomplete = strip.errors.length > 0 || strip.frames.some((f) => !f.geometry);
  const rateFindings = new Map();
  const rateAssessed = new Map([['off-device-pixel-grid', false], ['inputless-subpixel-drift', false]]);
  const rateNotComparable = new Set();
  // Every geometry sample in time order: each frame's, and those the page drew between frames.
  const temporalFrames = [
    ...strip.frames.filter((frame) => frame.geometry)
      .map((frame) => ({ frame, geometry: frame.geometry, atMs: frame.geometryAtMs, window: frame.window, captureMethod: frame.captureMethod })),
    ...(strip.geometrySamples ?? []).filter((sample) => sample.geometry)
      .map((sample) => ({ geometry: sample.geometry, atMs: sample.atMs, window: sample.window })),
  ].sort((a, b) => a.atMs - b.atMs);
  const method = (entry, what) => (entry.frame
    ? `${entry.captureMethod ?? 'recorded'} frame geometry ${what}`
    : `requestAnimationFrame geometry sampled between frames ${what}`);
  const temporalByWindow = new Map();
  for (const frame of temporalFrames) {
    const list = temporalByWindow.get(frame.window) ?? [];
    list.push(frame);
    temporalByWindow.set(frame.window, list);
  }
  const edgePosition = (element, edge) => ({
    left: element.rect.x,
    top: element.rect.y,
    right: element.rect.x + element.rect.width,
    bottom: element.rect.y + element.rect.height,
  })[edge];
  const isOnDevicePixelGrid = (element, edge, dpr) => {
    const devicePixels = edgePosition(element, edge) * dpr;
    return Math.abs(devicePixels - Math.round(devicePixels)) <= 0.01;
  };
  for (const frame of temporalFrames) {
    const dpr = frame.geometry.devicePixelRatio;
    if (!Number.isFinite(dpr) || dpr <= 0 || frame.geometry.animations?.running > 0) continue;
    for (const element of frame.geometry.elements ?? []) {
      if (!element.visible || !['control', 'container'].includes(element.kind) || element.runningAnimations > 0) continue;
      rateAssessed.set('off-device-pixel-grid', true);
      const peers = temporalByWindow.get(frame.window).filter((other) =>
        other.geometry?.documentId === frame.geometry.documentId
        && Number.isFinite(other.geometry?.devicePixelRatio));
      const frameIndex = peers.indexOf(frame);
      // The last frame's next neighbour is the first geometry taken after it once the step settled: a screencast that
      // delivers nothing after a one-frame defect still has that view of the edge.
      const settledAfter = frameIndex === peers.length - 1
        ? [...(strip.settleGeometry ?? []), ...(strip.endpoints ?? [])]
          .filter((o) => o.window === frame.window && o.atMs > frame.atMs
            && o.geometry?.documentId === frame.geometry.documentId && Number.isFinite(o.geometry?.devicePixelRatio))
          .sort((a, b) => a.atMs - b.atMs)[0]
        : undefined;
      for (const edge of ['left', 'top', 'right', 'bottom']) {
        const devicePixels = edgePosition(element, edge) * dpr;
        if (isOnDevicePixelGrid(element, edge, dpr)) continue;
        const adjacentAligned = [-1, 1].some((offset) => {
          const neighbor = peers[frameIndex + offset] ?? (offset === 1 ? settledAfter : undefined);
          const other = neighbor?.geometry?.elements?.find((item) => item.key === element.key);
          return other?.visible
            && isOnDevicePixelGrid(other, edge, neighbor.geometry.devicePixelRatio);
        });
        if (!adjacentAligned) continue;
        rateFindings.set('off-device-pixel-grid', frameFinding(
          'off-device-pixel-grid', element, frameFor(frame, frame.window),
          `${element.selector} ${edge} edge is ${devicePixels.toFixed(3)} device px at DPR ${dpr}`,
          'resting control or container edges align within 0.01 device px, or a fractional layout edge is isolated to one frame',
          'Place the resting control edge on a device-pixel boundary.',
          { ...sampledAt(frame), method: method(frame, 'and devicePixelRatio') },
        ));
        break;
      }
      if (rateFindings.has('off-device-pixel-grid')) break;
    }
    if (rateFindings.has('off-device-pixel-grid')) break;
  }
  for (const frames of temporalByWindow.values()) {
    const ordered = frames.filter((frame) => frame.geometry?.documentId);
    for (let i = 1; i < ordered.length; i++) {
      const beforeFrame = ordered[i - 1];
      const afterFrame = ordered[i];
      const beforeGeometry = beforeFrame.geometry;
      const afterGeometry = afterFrame.geometry;
      if (!Number.isFinite(beforeGeometry.inputSequence)
        || !Number.isFinite(afterGeometry.inputSequence)) continue;
      if (beforeGeometry.documentId !== afterGeometry.documentId) {
        rateNotComparable.add('inputless-subpixel-drift');
        continue;
      }
      rateAssessed.set('inputless-subpixel-drift', true);
      if (beforeGeometry.inputSequence !== afterGeometry.inputSequence) continue;
      if (beforeGeometry.animations?.running > 0 || afterGeometry.animations?.running > 0) continue;
      const beforeElements = new Map((beforeGeometry.elements ?? []).filter((e) => e.visible).map((e) => [e.key, e]));
      for (const after of (afterGeometry.elements ?? []).filter((e) => e.visible)) {
        const before = beforeElements.get(after.key);
        if (!before || before.runningAnimations > 0 || after.runningAnimations > 0) continue;
        const delta = Math.max(
          Math.abs(after.rect.x - before.rect.x),
          Math.abs(after.rect.y - before.rect.y),
          Math.abs(after.rect.width - before.rect.width),
          Math.abs(after.rect.height - before.rect.height),
        );
        if (delta <= 0.0001 || delta >= 1) continue;
        rateFindings.set('inputless-subpixel-drift', frameFinding(
          'inputless-subpixel-drift', after, frameFor(afterFrame, afterFrame.window),
          `${after.selector} moved ${delta.toFixed(4)} CSS px between consecutive frames with no input`,
          'no geometry delta from 0.0001 to less than 1 CSS px between consecutive input-free frames',
          'Keep the element geometry stable between frames when no input is active.',
          {
            geometryDelta: delta,
            ...sampledAt(afterFrame),
            ...(beforeFrame.frame ? { previousFrame: beforeFrame.frame.index } : { previousSampleAtMs: beforeFrame.atMs }),
            method: method(afterFrame, 'with unchanged input sequence'),
          },
        ));
        break;
      }
      if (rateFindings.has('inputless-subpixel-drift')) break;
    }
    if (rateFindings.has('inputless-subpixel-drift')) break;
  }

  for (const { window, observations } of comparableWindows) {
    const first = observations[0];
    const endpoint = observations.find((o) => o.phase === 'settle')
      ?? [...observations].reverse().find((o) => o.phase === 'transition')
      ?? observations[0];
    const firstByKey = new Map((first.elements ?? []).map((e) => [e.key, e]));
    const endByKey = new Map((endpoint.elements ?? []).map((e) => [e.key, e]));
    const endpointFrame = observations.filter((o) => o.frame).at(-1)?.frame;

    // Compare content relative to its sampled container. A resize or coordinated movement preserves this offset;
    // only separation between the parent and its content is drift.
    for (const [key, parentBefore] of firstByKey) {
      if (parentBefore.kind !== 'container' || !parentBefore.visible) continue;
      const parentAfter = endByKey.get(key);
      if (!parentAfter?.visible) continue;
      for (const [childKey, childBefore] of firstByKey) {
        const nearestContainer = childBefore.ancestors?.find((ancestor) => firstByKey.get(ancestor)?.kind === 'container');
        if (childBefore.kind !== 'content' || !childBefore.visible || nearestContainer !== key) continue;
        const childAfter = endByKey.get(childKey);
        if (!childAfter?.visible || childAfter.ancestors?.find((ancestor) => endByKey.get(ancestor)?.kind === 'container') !== key) continue;
        const beforeOffset = {
          x: childBefore.rect.x - parentBefore.rect.x,
          y: childBefore.rect.y - parentBefore.rect.y,
        };
        const afterOffset = {
          x: childAfter.rect.x - parentAfter.rect.x,
          y: childAfter.rect.y - parentAfter.rect.y,
        };
        const childBeforeLayout = childBefore.layoutRect ?? childBefore.rect;
        const parentBeforeLayout = parentBefore.layoutRect ?? parentBefore.rect;
        const childAfterLayout = childAfter.layoutRect ?? childAfter.rect;
        const parentAfterLayout = parentAfter.layoutRect ?? parentAfter.rect;
        const beforeLayoutOffset = {
          x: childBeforeLayout.x - parentBeforeLayout.x,
          y: childBeforeLayout.y - parentBeforeLayout.y,
        };
        const afterLayoutOffset = {
          x: childAfterLayout.x - parentAfterLayout.x,
          y: childAfterLayout.y - parentAfterLayout.y,
        };
        const dx = afterOffset.x - beforeOffset.x - (afterLayoutOffset.x - beforeLayoutOffset.x);
        const dy = afterOffset.y - beforeOffset.y - (afterLayoutOffset.y - beforeLayoutOffset.y);
        const delta = Math.max(Math.abs(dx), Math.abs(dy));
        if (delta > 8) {
          add('container-content-drift', makeFinding(
            'container-content-drift', childAfter, { ...endpoint, window },
            `${childAfter.selector} visually separated ${Math.round(delta)} CSS px from its normal in-flow position relative to ${parentAfter.selector}`,
            'transformed content-to-container separation stays within 8 CSS px; normal in-flow reflow is excluded',
            'Keep surrounding content anchored, or reserve its final layout space before the transition.',
            { containerSelector: parentAfter.selector, geometryDelta: { x: dx, y: dy } },
          ));
        }
      }
    }

    // A content or container node hidden between two visible observations is a general flicker, not only a control issue.
    for (const [key, before] of firstByKey) {
        const after = endByKey.get(key);
        if (!before.visible || !after?.visible || !['container', 'content', 'chrome'].includes(before.kind)) continue;
        const vanishedIndex = observations.findIndex((o, index) => index > 0 && index < observations.length - 1
          && !(o.elements ?? []).find((e) => e.key === key)?.visible);
        const vanished = observations[vanishedIndex];
        if (vanished) {
          const previousVisibleObservation = [...observations.slice(0, vanishedIndex)].reverse().find((o) => (o.elements ?? []).some((e) => e.key === key && e.visible));
          const lastVisible = previousVisibleObservation?.elements?.find((e) => e.key === key && e.visible);
          add('content-flicker', makeFinding(
            'content-flicker', before, vanished,
            `${before.selector} disappeared at ${vanished.atMs} ms and was visible again at the end`,
            'content visible at both ends stays visible in sampled frames',
            'Avoid hiding readable content midway through the transition.',
            { box: lastVisible?.rect, lastVisibleAtMs: previousVisibleObservation?.atMs },
          ));
        }
    }

    // Measure line-box overlap only when hit-testing puts painted chrome above the text.
    for (const o of observations) {
      const elements = new Map((o.elements ?? []).map((element) => [element.key, element]));
      for (const overlap of o.occlusions ?? []) {
        if (overlap.coverage <= 0.05) continue;
        // Decorative text is not read, and text scrolled under heavy glass is the glass doing its job; the page at rest (scrollTop 0) stays strict.
        if (overlap.decorative) continue;
        if (overlap.scrolled && overlap.backdropBlur >= washBlurPx(overlap.lineHeight)) continue;
        const chrome = elements.get(overlap.chromeKey);
        const text = elements.get(overlap.textKey);
        if (!chrome?.visible || !text?.visible || !text.text) continue;
        add('chrome-over-text', makeFinding(
          'chrome-over-text', text, o,
          `${chrome.selector} paints over ${Math.round(overlap.coverage * 100)}% of sampled text line boxes in ${text.selector}`,
          'painted chrome overlaps no more than 5% of sampled text line boxes',
          'Give page content space below fixed or sticky chrome so text remains readable.',
          { chromeSelector: chrome.selector, box: overlap.box, paintedCoverage: overlap.coverage },
        ));
      }
    }

    // Only motion after the explicit settle point is a post-settle jump. A deliberate large movement during an active
    // transition is not judged by this detector. The settle point is when the step's action, its settle waits included,
    // ended; the geometry read after it can come a few hundred ms later on a busy runner, after a change it should have
    // caught (#585). So the first geometry observed from the settle point on is what later geometry is measured from.
    const settledWindow = observations.some((o) => o.phase === 'settle')
      ? observations.filter((o) => o.phase === 'post-settle' || o.phase === 'settle')
      : [];
    const [settled, ...later] = settledWindow;
    if (settled) for (const before of settled.elements ?? []) {
        if (!before.visible) continue;
        for (const o of later) {
          const after = (o.elements ?? []).find((e) => e.key === before.key);
          if (!after?.visible) continue;
          const delta = Math.max(Math.abs(after.rect.x - before.rect.x), Math.abs(after.rect.y - before.rect.y), Math.abs(after.rect.width - before.rect.width), Math.abs(after.rect.height - before.rect.height));
          if (delta > 24) {
            add('post-settle-jump', makeFinding(
              'post-settle-jump', after, o,
              `${before.selector} moved ${Math.round(delta)} CSS px after settling`,
              'no geometry change over 24 CSS px during the post-settle observation window',
              'Do not apply delayed layout changes after the transition has settled.',
              { geometryDelta: delta },
            ));
            break;
          }
        }
        if (issues.has('post-settle-jump')) break;
    }
  }

  // A finite window can say how long an indicator remained visible, never that it will continue forever.
  const spinnerRows = [];
  for (const [window, observations] of byWindow) {
    const keys = new Map();
    for (const o of observations) for (const item of o.elements ?? []) {
        if (!item.spinner) continue;
        const row = keys.get(item.key) ?? { key: item.key, selector: item.selector, label: item.label, firstAtMs: Infinity, lastAtMs: -Infinity, lastVisibleAtEnd: false, persistentAnimationAtEnd: false, observations: 0 };
        if (item.visible) { row.firstAtMs = Math.min(row.firstAtMs, o.atMs); row.lastAtMs = Math.max(row.lastAtMs, o.atMs); row.observations++; }
        if (o.endpoint) {
          row.lastVisibleAtEnd = item.visible;
          row.persistentAnimationAtEnd = item.persistentAnimations > 0;
        }
        row.windowId = window;
        keys.set(item.key, row);
    }
    for (const row of keys.values()) {
        row.observedMs = Number.isFinite(row.firstAtMs) ? Math.max(0, row.lastAtMs - row.firstAtMs) : 0;
        spinnerRows.push(row);
    }
  }
  strip.spinnerObservations = spinnerRows;
  const activeSpinner = spinnerRows.find((s) => s.lastVisibleAtEnd);
  if (activeSpinner) {
    const frame = [...strip.frames].reverse().find((f) => f.window === activeSpinner.windowId && f.geometry?.elements?.some((e) => e.key === activeSpinner.key && e.visible));
    const element = frame?.geometry?.elements?.find((e) => e.key === activeSpinner.key);
    add('persistent-spinner', {
    check: 'filmstrip',
    pass: false,
    advisory: true,
    detector: 'persistent-spinner',
    measured: `${activeSpinner.selector} remained visible for ${activeSpinner.observedMs} ms of the ${strip.observationWindowMs} ms observation window and was still visible at its end; duration beyond this finite window is unknown`,
    threshold: `report the actual observation window (${strip.observationWindowMs} ms); no infinite-duration claim`,
    selector: activeSpinner.selector,
    label: `spinner still visible: ${activeSpinner.label || activeSpinner.selector}`,
    frame: frame?.index,
    frameAtMs: frame?.screenshotAtMs,
    window: frame?.windowName,
    box: element?.rect,
    fix: 'Confirm the loading state has a real completion path; review the finite observation window before calling it stuck.',
  });
  }

  const detectorNames = ['container-content-drift', 'persistent-spinner', 'chrome-over-text', 'post-settle-jump', 'content-flicker'];
  const results = [];
  for (const detector of ['off-device-pixel-grid', 'inputless-subpixel-drift', ...detectorNames]) {
    if (rateFindings.has(detector)) {
      results.push(rateFindings.get(detector));
      continue;
    }
    if (rateAssessed.has(detector)) {
      const assessed = rateAssessed.get(detector);
      const notComparable = detector === 'inputless-subpixel-drift'
        && !captureIncomplete && !assessed && rateNotComparable.has(detector);
      const notAssessed = captureIncomplete || (!assessed && !notComparable);
      results.push({
        check: 'filmstrip',
        pass: !notAssessed,
        ...(notAssessed || notComparable ? { advisory: true, incomplete: true } : {}),
        detector,
        measured: captureIncomplete
          ? `${detector}: not assessed; one or more frame or geometry samples failed or were missed`
          : notComparable
            ? `${detector}: not assessed; no consecutive frames share a document after navigation`
          : assessed
            ? `${detector}: none observed in ordered frame geometry`
            : `${detector}: not assessed; the required device-pixel or input metadata is unavailable`,
        threshold: detector === 'off-device-pixel-grid'
          ? 'resting control or container edges align within 0.01 device px, or a fractional layout edge is isolated to one frame'
          : 'no geometry delta from 0.0001 to less than 1 CSS px between consecutive input-free frames',
      });
      continue;
    }
    const bad = issues.get(detector);
    if (bad) { results.push(bad); continue; }
    const comparable = comparableWindows.length > 0;
    const notAssessed = captureIncomplete || !comparable;
    results.push({
        check: 'filmstrip',
        pass: !notAssessed,
        ...(notAssessed ? { advisory: true, incomplete: true } : {}),
        detector,
        measured: captureIncomplete
          ? `${detector}: not assessed; one or more frame or geometry samples failed or were missed`
          : comparable
            ? `${detector}: none observed in ${strip.observationWindowMs} ms`
            : `${detector}: not comparable; navigation changed the document or window`,
        threshold: 'detector-specific geometry in ordered timed frames',
        label: detector,
    });
  }
  if (!strip.complete) {
    results.push({
      check: 'filmstrip',
      pass: false,
      detector: 'capture',
      measured: strip.errors.length ? strip.errors.join('; ') : strip.truncated ? `capture window stopped at ${strip.observationWindowMs} ms before the transition ended` : 'filmstrip capture was incomplete',
      threshold: 'every scheduled frame, geometry sample and contact sheet is available',
      label: 'filmstrip capture incomplete',
      fix: 'Inspect the capture errors and increase the evidence cap with --evidence-max none when a complete review packet is required.',
      incomplete: true,
    });
  }
  for (const result of results) delete result._frameImage;
  return results;
}

async function makeContactSheet(browser, outDir, frames) {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    const items = frames.map((frame) => ({
      src: `data:image/png;base64,${frame._imageData?.toString('base64') ?? fs.readFileSync(path.resolve(outDir, frame.image)).toString('base64')}`,
      label: `#${frame.index} +${frame.screenshotAtMs} ms · ${frame.windowName} · ${frame.url}`,
    }));
    const png = await page.evaluate(async (items) => {
      const images = await Promise.all(items.map(({ src }) => new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = src;
      })));
      const columns = 4;
      const tileWidth = 320;
      const tileHeight = 220;
      const rows = Math.ceil(images.length / columns);
      const canvas = document.createElement('canvas');
      canvas.width = columns * tileWidth;
      canvas.height = rows * tileHeight;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.font = '12px sans-serif';
      for (let i = 0; i < images.length; i++) {
        const x = (i % columns) * tileWidth;
        const y = Math.floor(i / columns) * tileHeight;
        const img = images[i];
        const scale = Math.min((tileWidth - 16) / img.naturalWidth, (tileHeight - 38) / img.naturalHeight);
        const w = img.naturalWidth * scale;
        const h = img.naturalHeight * scale;
        ctx.drawImage(img, x + (tileWidth - w) / 2, y + 4, w, h);
        ctx.fillStyle = '#111';
        ctx.fillText(items[i].label.slice(0, 52), x + 8, y + tileHeight - 14);
      }
      const b64 = canvas.toDataURL('image/png').split(',')[1];
      return b64;
    }, items);
    return save(outDir, 'filmstrips', await shrink(browser, Buffer.from(png, 'base64'), { maxWidth: 1600 }));
  } finally {
    await context.close();
  }
}

export async function cropFilmstripFrame(browser, outDir, frame, finding) {
  if (!frame?.image || !finding?.box) return undefined;
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    const src = fs.readFileSync(path.resolve(outDir, frame.image)).toString('base64');
    const png = await page.evaluate(async ({ src, box }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${src}`;
      await img.decode();
      const pad = 24;
      const x = Math.max(0, Math.floor(box.x - pad));
      const y = Math.max(0, Math.floor(box.y - pad));
      const right = Math.min(img.naturalWidth, Math.ceil(box.x + box.width + pad));
      const bottom = Math.min(img.naturalHeight, Math.ceil(box.y + box.height + pad));
      const c = document.createElement('canvas');
      c.width = Math.max(1, right - x);
      c.height = Math.max(1, bottom - y);
      const ctx = c.getContext('2d');
      ctx.drawImage(img, x, y, c.width, c.height, 0, 0, c.width, c.height);
      ctx.strokeStyle = '#ff1b1b';
      ctx.lineWidth = 3;
      ctx.strokeRect(box.x - x, box.y - y, box.width, box.height);
      return c.toDataURL('image/png').split(',')[1];
    }, { src, box: finding.box });
    return save(outDir, 'evidence', await shrink(browser, Buffer.from(png, 'base64')));
  } finally {
    await context.close();
  }
}
