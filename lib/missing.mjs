// A target that isn't on the page: whether the page is still changing, so it may yet come, and what is there instead.

/** Runs on the page: `state` changes when elements come or go, the words on screen or a progress bar change, or the page
 * moves on; `loading` while it says it is loading. */
export function stirring() {
  let elements = 0;
  let words = document.body?.innerText ?? '';
  let loading = document.readyState !== 'complete';
  const walk = (root) => {
    for (const el of root.querySelectorAll('*')) {
      elements++;
      if (el.getAttribute('aria-busy') === 'true' && el.checkVisibility()) loading = true;
      if (el.localName === 'progress' || el.role === 'progressbar') words += ` ${el.value ?? el.ariaValueNow}`;
      if (el.shadowRoot) {
        for (const child of el.shadowRoot.children) words += ` ${child.innerText ?? ''}`;
        walk(el.shadowRoot);
      }
    }
  };
  walk(document);
  let hash = 0;
  for (let i = 0; i < words.length; i++) hash = (hash * 31 + words.charCodeAt(i)) | 0;
  return { state: `${performance.timeOrigin} ${location.href} ${elements} ${hash}`, loading };
}

/** The accessible names of a role in a Playwright aria snapshot, in page order ('' for one without a name). */
export function namesIn(snapshot, role) {
  const names = [];
  for (const line of snapshot.split('\n')) {
    // `- button "Help":`, or quoted as a YAML key when the name needs it: `- 'button "Date: today"':`.
    const quoted = /^\s*- '((?:[^']|'')*)'/.exec(line);
    const node = quoted ? quoted[1].replaceAll("''", "'") : line.replace(/^\s*- /, '');
    const m = /^([a-z]+)(?: ("(?:[^"\\]|\\.)*"))?(?=$|[ :])/.exec(node);
    if (m?.[1] === role) names.push(m[2] ? JSON.parse(m[2]) : '');
  }
  return names;
}

const pairs = (s) => { const t = s.toLowerCase(); return new Set(Array.from({ length: Math.max(0, t.length - 1) }, (_, i) => t.slice(i, i + 2))); };
/** How alike two names are, 0 to 1, by the letter pairs they share. */
function likeness(a, b) {
  const [p, q] = [pairs(a), pairs(b)];
  return p.size + q.size ? (2 * [...p].filter((x) => q.has(x)).length) / (p.size + q.size) : 0;
}

const plural = (role) => (/(s|x|ch|sh)$/.test(role) ? `${role}es` : `${role}s`);
const clip = (s, max) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const LIST_MAX = 160;

/** The names there are, those most like the one asked for first, as many as fit in a line. */
export function listNames(role, names, asked) {
  const named = [...new Set(names.filter(Boolean))];
  const unnamed = names.filter((n) => !n).length;
  if (!names.length) return `No other ${role} here.`;
  if (typeof asked === 'string') named.sort((a, b) => likeness(b, asked) - likeness(a, asked));
  const shown = [];
  for (const n of named) {
    const next = JSON.stringify(clip(n, 60));
    if (shown.length && shown.join(', ').length + next.length > LIST_MAX) break;
    shown.push(next);
  }
  if (named.length > shown.length) shown.push(`and ${named.length - shown.length} more`);
  if (unnamed) shown.push(`${unnamed} without a name`);
  const list = `${plural(role)} here: ${shown.join(', ')}.`;
  return list[0].toUpperCase() + list.slice(1);
}

const said = (v) => clip(typeof v === 'object' ? `/${v.regex}/${v.flags ?? ''}` : JSON.stringify(v), 80);

/** What to say of a target that isn't on the page: for a role, the names of that role that are. */
export async function hereInstead(page, t, after = '') {
  const what = [
    t.role && `${t.role}${t.name !== undefined ? ` named ${t.exact ? 'exactly ' : ''}${said(t.name)}` : ''}`,
    !t.role && t.text !== undefined && `visible text ${said(t.text)}`,
    t.selector && (t.role ? `matching css=${clip(t.selector, 80)}` : t.text === undefined && `visible match for css=${clip(t.selector, 80)}`),
    t.nth && `at nth ${t.nth}`,
  ].filter(Boolean).join(' ');
  const none = `No ${what}${after}.`;
  if (!t.role) return none;
  const snapshot = await page.locator('body').ariaSnapshot({ timeout: 5000 }).catch(() => null);
  return snapshot === null ? none : `${none} ${listNames(t.role, namesIn(snapshot, t.role), t.name)}`;
}
