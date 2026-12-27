#!/usr/bin/env node
import '../lib/own-types.mjs';

try {
  // Loaded once own-types' hook is in place: a static import would load the CLI's .ts files before it.
  const { main } = await import('../lib/cli.mjs');
  process.exitCode = await main(process.argv.slice(2));
} catch (e) {
  console.error(`flow-review: ${e.message}`);
  process.exitCode = 2;
}
