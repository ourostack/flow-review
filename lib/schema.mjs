// The published JSON Schemas and their validators.
import { readFileSync } from 'node:fs';
import Ajv from 'ajv';

const read = (name) => JSON.parse(readFileSync(new URL(`../schema/${name}`, import.meta.url), 'utf8'));

export const SCHEMAS = {
  flow: read('flow-review-0.schema.json'),
  report: read('flow-review-report-0.schema.json'),
  finding: read('finding-0.schema.json'),
  rubric: read('rubric-0.schema.json'),
  config: read('flow-review-config-0.schema.json'),
  parity: read('parity-0.schema.json'),
  'parity-report': read('parity-report-0.schema.json'),
  constrained: read('constrained-0.schema.json'),
};

const ajv = new Ajv({ allErrors: true, strict: false });
const compiled = Object.fromEntries(Object.entries(SCHEMAS).map(([k, s]) => [k, ajv.compile(s)]));

/** Validates `value` against a named schema; returns a list of readable errors (empty when valid). */
export function validate(kind, value) {
  const fn = compiled[kind];
  if (!fn) throw new Error(`no schema named ${kind}`);
  if (fn(value)) return [];
  // A mistyped step key makes every kind of step report what it lacks: say the key, and drop what is said of that step as a
  // whole (and of the steps holding it, if nested). Errors inside its other keys stay.
  const typos = kind === 'flow' ? unknownStepKeys(value) : [];
  const isStep = (path) => /^\/(steps|themeSteps\/(light|dark)|checks\/duo\/quietSteps)\/\d+(\/act\/during\/\d+)*$/.test(path);
  const ofTheTypo = (e) => isStep(e.instancePath) && typos.some((t) => `${t.path}/`.startsWith(`${e.instancePath}/`));
  return [...typos.map((t) => `${t.path} ${t.message}`), ...formatErrors(fn.errors.filter((e) => !ofTheTypo(e)))].slice(0, 12);
}

/** The steps holding a key their surface's steps don't have, with the nearest one they do. */
function unknownStepKeys(flow) {
  const agent = String(flow?.surface).startsWith('agent-');
  const { definitions } = SCHEMAS.flow;
  const out = [];
  const visit = (steps, at, kind = 'uiStep') => {
    const step = definitions[kind];
    const keys = Object.keys(step.properties);
    const verbs = step.oneOf.flatMap((o) => o.required);
    for (const [i, s] of (Array.isArray(steps) ? steps : []).entries()) {
      if (!s || typeof s !== 'object') continue;
      const hasVerb = verbs.some((v) => v in s);
      for (const key of Object.keys(s).filter((k) => !keys.includes(k))) {
        // A step does one thing, so one that already does can't have meant another.
        const could = hasVerb ? keys.filter((k) => !verbs.includes(k)) : verbs;
        const near = nearest(key, could);
        out.push({ path: `${at}/${i}`, message: `unknown step ${hasVerb ? 'key ' : ''}"${key}"; ${near ? `did you mean "${near}"?` : `${hasVerb ? 'beside what it does, a step can have' : 'a step is one of'} ${could.join(', ')}`}` });
      }
      if (kind === 'uiStep') visit(s.act?.during, `${at}/${i}/act/during`);
    }
  };
  visit(flow?.steps, '/steps', agent ? 'agentStep' : 'uiStep');
  for (const theme of ['light', 'dark']) visit(flow?.themeSteps?.[theme], `/themeSteps/${theme}`);
  visit(flow?.checks?.duo?.quietSteps, '/checks/duo/quietSteps');
  return out;
}

/** The word within two edits of `word` (a short word: one), ignoring case, the closest first. */
function nearest(word, words) {
  const edits = (a, b) => {
    let row = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const next = [i];
      for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      row = next;
    }
    return row[b.length];
  };
  const [best] = words.map((w) => [edits(word.toLowerCase(), w.toLowerCase()), w]).sort((a, b) => a[0] - b[0]);
  return best && best[0] <= Math.min(2, best[1].length - 2) ? best[1] : undefined;
}

export function formatErrors(errors) {
  // anyOf/oneOf produce one error per branch; keep the most specific (deepest) ones so the message points at the field.
  const list = (errors ?? []).filter((e) => !['anyOf', 'oneOf', 'allOf', 'if'].includes(e.keyword));
  const deepest = Math.max(0, ...list.map((e) => e.instancePath.split('/').length));
  const pick = list.filter((e) => e.instancePath.split('/').length >= deepest - 1);
  const out = [...new Set((pick.length ? pick : errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}${e.params?.additionalProperty ? ` (${e.params.additionalProperty})` : ''}${e.params?.allowedValues ? ` (${e.params.allowedValues.join(', ')})` : ''}`))];
  return out.slice(0, 12);
}

/** A validator for an arbitrary JSON Schema (an agent step's jsonShape). */
export function shapeValidator(schema) {
  const fn = new Ajv({ allErrors: true, strict: false }).compile(schema);
  return (value) => (fn(value) ? [] : formatErrors(fn.errors));
}
