// Minimal headless-Chrome driver over the DevTools protocol for phone-width checks (scripts/phone-shots.mjs and
// test/mobile.layout.test.js). Node 22's built-in WebSocket; no npm dependency. Not used by the app at runtime.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// CHROME wins (CI exports it from browser-actions/setup-chrome); otherwise the first installed Chrome/Chromium on
// Windows, macOS or Linux. When none is found the Windows path is returned so error messages name something.
const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium',
];
export function findChrome(env = process.env) {
  if (env.CHROME) return env.CHROME;
  return CHROME_CANDIDATES.find((p) => { try { return fs.existsSync(p); } catch { return false; } }) || CHROME_CANDIDATES[0];
}
export const DEFAULT_CHROME = findChrome();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Layout facts about the page on screen, measured against the device width (not innerWidth, which Chrome's mobile
// emulation widens to fit overflowing content). Offenders are visible, non-fixed elements past the right edge that
// are not inside a scroll container of their own.
export const MEASURE = (W) => `(() => {
  const vw = ${W}, sw = Math.max(document.documentElement.scrollWidth, window.innerWidth);
  const off = [];
  for (const el of document.querySelectorAll('body *')) {
    if (el.checkVisibility && !el.checkVisibility()) continue;
    let fixed = false; for (let a = el; a && a !== document.body; a = a.parentElement) { if (getComputedStyle(a).position === 'fixed') { fixed = true; break; } } if (fixed) continue;
    const r = el.getBoundingClientRect(); if (r.width === 0 || r.right <= vw + 1) continue;
    let inScroller = false; for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) { const o = getComputedStyle(a).overflowX; if (['auto', 'scroll', 'hidden', 'clip'].includes(o) && a.getBoundingClientRect().right <= vw + 1) { inScroller = true; break; } }
    if (!inScroller) off.push({ sel: el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\\s+/).slice(0, 3).join('.') : ''), right: Math.round(r.right) });
  }
  const main = document.querySelector('main.content');
  const mainTop = main ? main.getBoundingClientRect().top : null;
  // Navigation lists drawn above the main content (the old phone bug: the whole rail dumped above the page).
  const navAbove = main ? [...document.querySelectorAll('nav, aside, ul')].filter((n) => !main.contains(n) && n.checkVisibility() && getComputedStyle(n).position !== 'fixed' && !n.closest('[style*="fixed"]') && n.getBoundingClientRect().height > 0 && n.getBoundingClientRect().bottom <= mainTop + 1 && (n.getBoundingClientRect().height > 120 || [...n.querySelectorAll('a')].filter((a) => a.checkVisibility()).length > 6)).map((n) => n.tagName.toLowerCase() + '.' + n.className) : [];
  const tabs = document.querySelector('.m-tabs');
  const tabsBox = tabs && tabs.checkVisibility() ? tabs.getBoundingClientRect() : null;
  return { path: location.pathname + location.search, vw, sw, overflow: sw > vw, offenders: off.sort((a, b) => b.right - a.right).slice(0, 6),
    mainTop: mainTop == null ? null : Math.round(mainTop), navAbove, tabsVisible: !!tabsBox, tabsBottom: tabsBox ? Math.round(tabsBox.bottom) : null,
    tabHrefs: tabs ? [...tabs.querySelectorAll(':scope > a')].map((a) => a.getAttribute('href')) : [],
    topbarHeight: Math.round((document.querySelector('.topbar') || { getBoundingClientRect: () => ({ height: 0 }) }).getBoundingClientRect().height),
    pageHeadVisible: !!document.querySelector('.page-head')?.checkVisibility(), mHeadVisible: !!document.querySelector('.m-head')?.checkVisibility() };
})()`;

// The same lifetime signal cancels outstanding waits on disconnect and during shutdown.
async function waitFor(target, event, ms, description, signal) {
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(ms);
  try {
    const [result] = await once(target, event, { signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    if (deadline.aborted) throw new Error(description + ' timed out');
    throw error;
  }
}

async function debuggerUrl(port, signal, ms) {
  const startup = AbortSignal.timeout(ms);
  while (!startup.aborted) {
    signal.throwIfAborted();
    try {
      const response = await fetch('http://127.0.0.1:' + port + '/json/list', {
        signal: AbortSignal.any([signal, startup, AbortSignal.timeout(1000)]),
      });
      const pages = await response.json();
      const page = pages.find((item) => item.type === 'page');
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch { /* Chrome may accept connections before it serves the target list. */ }
    signal.throwIfAborted();
    if (!startup.aborted) await sleep(200);
  }
  throw new Error('Chrome debugger discovery timed out');
}

// args: extra Chrome flags (e.g. the fake camera ones); userAgent: an emulated browser string (e.g. iPhone Safari).
export async function launchPhone({ chrome = DEFAULT_CHROME, width = 390, height = 844, mobile = true, scale = 2, args = [], userAgent = null, timeoutMs = 20000 } = {}) {
  if (!fs.existsSync(chrome)) return null;
  const port = 9300 + Math.floor(Math.random() * 600);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-phone-'));
  const sandbox = process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : [];
  const proc = spawn(chrome, [...sandbox, '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, ...args, 'about:blank'], { stdio: 'ignore' });
  const lifetime = new AbortController();
  const signal = lifetime.signal;
  const events = new EventTarget();
  let ws;
  let cleanup;
  let childClosed = false;
  let nextId = 1;

  function close(reason = new Error('Chrome session closed')) {
    lifetime.abort(reason);
    cleanup ??= Promise.resolve().then(async () => {
      try { ws?.close(); } catch { /* The peer may have already disconnected. */ }
      try {
        if (proc.pid && !childClosed) {
          const stopped = waitFor(proc, 'close', 300, 'Chrome shutdown');
          proc.kill('SIGTERM');
          await stopped.catch(() => {});
        }
        if (proc.pid && !childClosed) {
          const stopped = waitFor(proc, 'close', 2000, 'Chrome forced shutdown');
          proc.kill('SIGKILL');
          await stopped;
        }
      } finally {
        await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
      }
    });
    return cleanup;
  }

  function disconnected(error) {
    close(error).catch(() => {}); // The caller's close() also awaits this cleanup.
  }
  proc.once('error', disconnected);
  proc.once('close', () => {
    childClosed = true;
    disconnected(new Error('Chrome process exited'));
  });

  try {
    const url = await debuggerUrl(port, signal, Math.min(timeoutMs, 12000));
    signal.throwIfAborted();
    ws = new WebSocket(url);
    ws.addEventListener('error', () => disconnected(new Error('Chrome WebSocket error')));
    ws.addEventListener('close', () => disconnected(new Error('Chrome WebSocket closed')));
    await waitFor(ws, 'open', Math.min(timeoutMs, 10000), 'Chrome WebSocket open', signal);
    ws.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      const name = message.id ? 'reply:' + message.id : message.method;
      if (name) events.dispatchEvent(new CustomEvent(name, { detail: message }));
    };
    const send = async (method, params = {}) => {
      signal.throwIfAborted();
      const id = nextId++;
      ws.send(JSON.stringify({ id, method, params }));
      const reply = await waitFor(events, 'reply:' + id, timeoutMs, 'Chrome CDP ' + method, signal);
      if (reply.detail.error) throw new Error(reply.detail.error.message);
      return reply.detail.result;
    };
    const waitForEvent = async (method, ms = timeoutMs) => {
      try { return (await waitFor(events, method, ms, method, signal)).detail.params; }
      catch { return null; } // Existing callers treat a missed event as optional.
    };
    await send('Page.enable'); await send('Network.enable'); await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile });
    await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    if (userAgent) await send('Emulation.setUserAgentOverride', { userAgent });
    const evaluate = async (expression) => (await send('Runtime.evaluate', { returnByValue: true, awaitPromise: true, expression })).result.value;
    return {
      send, evaluate, waitForEvent,
      async setCookies(base, cookies) { const host = new URL(base).hostname; for (const [name, value] of Object.entries(cookies)) await send('Network.setCookie', { name, value: String(value), domain: host, path: '/' }); },
      async open(url, settle = 700) { const loaded = waitForEvent('Page.loadEventFired'); await send('Page.navigate', { url }); await loaded; await sleep(settle); return evaluate(MEASURE(width)); },
      async screenshot() { return Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'); },
      close: () => close(),
    };
  } catch (error) {
    await close();
    throw error;
  }
}
