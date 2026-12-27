// A CommonJS flow in TypeScript, loaded with Node's own `require` (lib/load.mjs imports this file in its place). Imported,
// it would get a lesser `require` on many versions of Node: without `require.cache`, and unable to require some modules
// or, on the oldest, any.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const flow = new URL(import.meta.url).searchParams.get('flow');
export default createRequire(flow)(fileURLToPath(flow));
