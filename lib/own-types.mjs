// Node strips the types from a .ts file it loads, except under node_modules. Installed as a package, flow-review lives
// there, and the CLI loads Ouro AX's .ts files, so this strips flow-review's own files' types and no other package's.
import fs from 'node:fs';
import module from 'node:module';
import { fileURLToPath } from 'node:url';

const own = new URL('./', import.meta.url).href;

if (own.includes('/node_modules/')) {
  module.registerHooks({
    load(url, context, next) {
      if (!url.startsWith(own) || url.slice(own.length).includes('node_modules/') || !/\.m?ts$/.test(url)) return next(url, context);
      return { format: 'module', shortCircuit: true, source: strip(fs.readFileSync(fileURLToPath(url), 'utf8')) };
    },
  });
}

/** The source without its types. Node warns once that this function is experimental, which would land in every command's stderr. */
export function strip(source) {
  const { emitWarning } = process;
  process.emitWarning = (warning, ...rest) => (/stripTypeScriptTypes/.test(String(warning?.message ?? warning)) ? undefined : emitWarning.call(process, warning, ...rest));
  try {
    return module.stripTypeScriptTypes(source);
  } finally {
    process.emitWarning = emitWarning;
  }
}
