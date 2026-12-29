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
  '--remote-debugging-port=0',
  '--enable-automation',
  ],
});

const stop = async () => {
  await browser.close().catch(() => {});
  appServer.close();
};
process.once('SIGTERM', () => { void stop(); });
process.once('SIGINT', () => { void stop(); });

let port;
try {
  const session = await browser.newBrowserCDPSession();
  const command = await session.send('Browser.getBrowserCommandLine');
  await session.detach();
  const profile = command.arguments.find((arg) => arg.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length);
  if (!profile) throw new Error('Chrome did not report its profile directory');
  port = Number(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Chrome reported an invalid debugging port');
} catch (error) {
  throw new Error(`test Chrome CDP endpoint discovery failed: ${error.message}`);
}
process.stdout.write(`${JSON.stringify({ cdp: `http://127.0.0.1:${port}` })}\n`);

await new Promise((resolve) => setTimeout(resolve, 700));
const context = await browser.newContext();
const page = await context.newPage();
await page.evaluate(() => { window.name = 'boot-preview'; });
await new Promise((resolve) => setTimeout(resolve, 800));
await page.goto('http://127.0.0.1:5308/boot.html');
