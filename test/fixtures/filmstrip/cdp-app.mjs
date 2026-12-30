import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { launchBrowser } from '../../../lib/browser.mjs';
import { debuggingPort } from './debugging-port.mjs';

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
  // Within the 60 s a flow gives its app to say where it listens, counted from this process's start, so it can say what failed.
  port = await debuggingPort(profile, { running: () => browser.isConnected(), timeoutMs: 50_000 - performance.now() });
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
