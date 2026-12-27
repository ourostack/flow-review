// A CommonJS flow in TypeScript, loaded with Node's own `require` (lib/load.mjs imports this file in its place). Imported,
// it would get a lesser `require` on many versions of Node: without `require.cache` and, before 22.22.3, unable to
// require a module.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const flow = new URL(import.meta.url).searchParams.get('flow');
export default createRequire(flow)(fileURLToPath(flow));
