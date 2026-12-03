import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { launchBrowser } from '../../../lib/browser.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const appServer = http.createServer((req, res) => {
  const file = path.join(root, 'site', req.url === '/' ? 'boot.html' : path.basename(req.url));
  if (!file.startsWith(path.join(root, 'site')) || !fs.existsSync(file)) {
    res.statusCode = 404;
    return res.end('not found');
  }
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(fs.readFileSync(file));
});
appServer.listen(5308, '127.0.0.1');

const browser = await launchBrowser(chromium, {
  headless: true,
  args: [
  '--remote-debugging-address=127.0.0.1',
  '--remote-debugging-port=5309',
  ],
});

const stop = async () => {
  await browser.close().catch(() => {});
  appServer.close();
};
process.once('SIGTERM', () => { void stop(); });
process.once('SIGINT', () => { void stop(); });

const deadline = Date.now() + 15_000;
let endpointReady = false;
while (Date.now() < deadline) {
  try {
    const response = await fetch('http://127.0.0.1:5309/json/version', { signal: AbortSignal.timeout(300) });
    endpointReady = response.ok;
    if (endpointReady) break;
  } catch {}
  await new Promise((resolve) => setTimeout(resolve, 50));
}
if (!endpointReady) throw new Error('test Chrome did not expose CDP');
process.stdout.write(`${JSON.stringify({ cdp: 'http://127.0.0.1:5309' })}\n`);

await new Promise((resolve) => setTimeout(resolve, 700));
const context = await browser.newContext();
const page = await context.newPage();
await page.evaluate(() => { window.name = 'boot-preview'; });
await new Promise((resolve) => setTimeout(resolve, 800));
await page.goto('http://127.0.0.1:5308/boot.html');
