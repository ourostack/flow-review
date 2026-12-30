import { parseArgs } from 'node:util';

/**
 * node:util's parseArgs, refusing a value option given twice unless it is `multiple`: parseArgs keeps only the last
 * value. A switch given twice still means on.
 */
export function parseOptions(config) {
  const parsed = parseArgs({ ...config, tokens: true });
  const seen = new Set();
  for (const token of parsed.tokens) {
    const option = config.options[token.name];
    if (option?.type !== 'string' || option.multiple) continue;
    if (seen.has(token.name)) throw new Error(`--${token.name} was given more than once; give it once`);
    seen.add(token.name);
  }
  return parsed;
}
