import { parseArgs } from 'node:util';

export function parseOptions(config) {
  const parsed = parseArgs({ ...config, tokens: true });
  const seen = new Set();
  for (const token of parsed.tokens) {
    if (token.kind !== 'option' || config.options[token.name].multiple) continue;
    if (seen.has(token.name)) throw new Error(`--${token.name} cannot be repeated`);
    seen.add(token.name);
  }
  return parsed;
}
