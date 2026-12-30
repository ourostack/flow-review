import fs from 'node:fs';
import path from 'node:path';

/**
 * The port Chrome chose for `--remote-debugging-port=0`, once it has written it to its profile. Playwright connects over
 * a pipe, so a connected browser may not have written the file yet. The port is whole once its line has ended.
 */
export async function debuggingPort(profile, { running = () => true, timeoutMs }) {
  const file = path.join(profile, 'DevToolsActivePort');
  const until = Date.now() + timeoutMs;
  for (;;) {
    // Asked first, so a port written just before Chrome exited is not taken for one that answers.
    if (!running()) throw new Error('Chrome exited before it wrote its debugging port');
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const end = text.indexOf('\n');
    if (end >= 0) {
      const port = Number(text.slice(0, end));
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Chrome wrote an invalid debugging port: ${JSON.stringify(text.slice(0, end))}`);
      return port;
    }
    if (Date.now() >= until) throw new Error(`Chrome wrote no whole debugging port to ${file} in time`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
