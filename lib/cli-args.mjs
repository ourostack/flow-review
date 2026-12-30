import { parseArgs } from 'node:util';

/** node:util's parseArgs, refusing an option given twice unless it is `multiple`: parseArgs keeps only the last one. */
export function parseOptions(config) {
  const parsed = parseArgs({ ...config, tokens: true });
  const seen = new Set();
  for (const token of parsed.tokens) {
    if (token.kind !== 'option' || config.options[token.name].multiple) continue;
    if (seen.has(token.name)) throw new Error(`--${token.name} was given more than once; give it once`);
    seen.add(token.name);
  }
  return parsed;
}
