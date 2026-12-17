// Capture the Web UI in a fresh profile. No Hub login or agent is required.
// Override UI_URL, CHROME and OUT to select the page, browser and output folder.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const chrome = [process.env.CHROME, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((file) => file && fs.existsSync(file));
if (!chrome) throw new Error('Set CHROME to the path of a Chromium browser.');
const url = new URL(process.env.UI_URL || 'http://127.0.0.1:5181/');
if (!['http:', 'https:'].includes(url.protocol)) throw new Error('UI_URL must be an HTTP(S) address.');
const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
await response.body?.cancel();
if (!response.ok) throw new Error('Web UI returned HTTP ' + response.status);

const output = path.resolve(process.env.OUT || '.shots', 'fk1-login.png');
fs.mkdirSync(path.dirname(output), { recursive: true });
const temp = path.resolve(os.tmpdir());
const profile = fs.mkdtempSync(path.join(temp, 'aiomne-chrome-'));
try {
  execFileSync(chrome, [
    '--headless=new', '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--hide-scrollbars', '--window-size=1440,900',
    '--virtual-time-budget=3000', '--screenshot=' + output, url.href,
  ], { windowsHide: true, timeout: 30_000, stdio: 'ignore' });
  console.log('Screenshot saved to', output);
} finally {
  if (path.dirname(profile) === temp && path.basename(profile).startsWith('aiomne-chrome-')) {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
