// Pure helpers for the app shell (preferences file, coalesced timers, retry,
// request checks). Kept free of Electron so unit tests can cover them.
'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { execFile, execFileSync } = require('node:child_process');
const { isSshTarget } = require('./core.cjs');
const { isTailnetAddress } = require('./tailnet.cjs');

const RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES', 'EMFILE']);
function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

// Windows antivirus and indexers briefly lock freshly written files, so a
// rename can fail with EPERM once and succeed a moment later.
function writePrivateJson(file, data, { fsApi = fs, retryDelayMs = 60 } = {}) {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  let failure;
  for (let attempt = 0; attempt < 2; attempt++) {
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      const fd = fsApi.openSync(tmp, 'w', 0o600);
      try { fsApi.writeSync(fd, text); fsApi.fsyncSync(fd); } finally { fsApi.closeSync(fd); }
      fsApi.renameSync(tmp, file);
      return;
    } catch (error) {
      failure = error;
      try { fsApi.rmSync(tmp, { force: true }); } catch {}
      if (attempt === 0 && RETRYABLE.has(error.code)) { sleepSync(retryDelayMs); continue; }
      break;
    }
  }
  throw failure;
}

const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const isString = (value) => typeof value === 'string';
const ARRAY_ITEMS = {
  bots: (item) => isObject(item) && isString(item.id), avatarLibrary: (item) => isObject(item) && isString(item.id),
  savedTabs: (item) => isObject(item) && isString(item.url),
  order: isString, hidden: isString, overseerBots: isString, desktopTrustedBots: isString,
};
// A hand-edited or half-written preferences file must never hand the app a
// string where it iterates an array. Any field of the wrong type falls back to
// the default; keys the defaults do not know pass through untouched.
function normalizePreferences(raw, defaults) {
  const input = isObject(raw) ? raw : {};
  const out = { ...defaults, ...input };
  for (const [key, fallback] of Object.entries(defaults)) {
    const value = input[key];
    if (value === undefined) continue;
    if (Array.isArray(fallback)) out[key] = Array.isArray(value) ? value.filter(ARRAY_ITEMS[key] || isObject) : fallback;
    else if (fallback === null) out[key] = value === null || (isObject(value) && Number.isFinite(value.x) && Number.isFinite(value.y)) ? value : fallback;
    else if (isObject(fallback)) out[key] = isObject(value) ? value : fallback;
    else if (typeof value !== typeof fallback || (typeof value === 'number' && !Number.isFinite(value))) out[key] = fallback;
  }
  out.savedTabs = out.savedTabs.map(item => Object.hasOwn(item, 'localPdf') ? { ...item, localPdf: item.localPdf === true } : item);
  return out;
}

// Leading and trailing edge: an isolated call runs at once, and calls inside
// the next `ms` collapse into one more run when the window closes.
function coalesce(fn, ms) {
  let timer, pending = false;
  const arm = () => {
    timer = setTimeout(() => { timer = undefined; if (pending) { pending = false; fn(); arm(); } }, ms);
    timer.unref?.();
  };
  const schedule = () => { if (timer) { pending = true; return; } fn(); arm(); };
  schedule.flush = () => { if (pending) { clearTimeout(timer); timer = undefined; pending = false; fn(); arm(); } };
  return schedule;
}

// Runs `task` once `prev` settles and gives up on it after `ms`: a task that never settles (a page stuck in a script loop, a
// capture the compositor never answers) must not hold everything queued behind it. The task itself is not cancelled;
// onTimeout lets it stop at its next checkpoint. `tail` is what the next task chains on and never rejects.
function queueWithDeadline(prev, task, ms, onTimeout = () => {}) {
  const work = prev.then(() => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { onTimeout(); } catch {}
      reject(Object.assign(new Error('The tab did not answer in time, so its queue was released. Read the tab again before acting.'), { status: 503 }));
    }, ms);
    Promise.resolve().then(task).then(resolve, reject).finally(() => clearTimeout(timer));
  }));
  return { work, tail: work.catch(() => {}) };
}

// Debounced, change-detecting writer: `snapshot()` returns the object to
// persist; nothing is written when it serializes the same as the last write.
function createSaver({ snapshot, write, onError = () => {}, delayMs = 250 }) {
  let timer, lastText = null;
  function flush() {
    clearTimeout(timer); timer = undefined;
    try {
      const data = snapshot();
      if (!data) return 'empty';
      const text = JSON.stringify(data, null, 2);
      if (text === lastText) return 'unchanged';
      write(text);
      lastText = text;
      return 'written';
    } catch (error) { onError(error); return 'failed'; }
  }
  function schedule() { if (!timer) { timer = setTimeout(flush, delayMs); timer.unref?.(); } }
  return { schedule, flush, seed(data) { lastText = JSON.stringify(data, null, 2); } };
}

// Retry with growing delays. `now()` retries immediately (for example when the
// network returns) without resetting the backoff; `reset()` marks success.
function createRetry({ run, delays = [2000, 5000, 15000, 30000, 60000] }) {
  let timer, attempt = 0;
  const clear = () => { clearTimeout(timer); timer = undefined; };
  return {
    schedule() {
      if (timer) return;
      const ms = delays[Math.min(attempt++, delays.length - 1)];
      timer = setTimeout(() => { timer = undefined; run(); }, ms);
      timer.unref?.();
    },
    now() { clear(); run(); },
    reset() { attempt = 0; clear(); },
    get pending() { return !!timer; },
  };
}

// DNS-rebinding defense in depth: a page on another origin can be pointed at
// 127.0.0.1 but cannot make the browser send a loopback Host header.
function hostAllowed(header, port) {
  const match = /^(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/i.exec(String(header || ''));
  return !!match && Number(match[2]) === port;
}

// Chromium and pathToFileURL encode some characters differently (%, ~, [, ]),
// so trust is decided on the decoded path, never on the URL string.
function fileUrlMatches(href, file) {
  try {
    const url = new URL(href);
    if (url.protocol !== 'file:') return false;
    url.search = ''; url.hash = '';
    // Chromium leaves a stray % (one not starting an escape) unescaped.
    url.pathname = url.pathname.replace(/%(?![0-9a-fA-F]{2})/g, '%25');
    const norm = (value) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
    return norm(fileURLToPath(url)) === norm(file);
  } catch { return false; }
}

// A tray icon with no host to draw it is invisible, and hiding the window
// behind it would strand the app. GNOME needs the AppIndicator extension; other
// desktops either have a StatusNotifier host or fall back to an XEmbed tray.
function linuxTrayUsable({ desktop = '', hasWatcher = false } = {}) {
  return hasWatcher || !/gnome/i.test(desktop);
}

function pollTier({ visible, minimized, focused }) {
  if (!visible || minimized) return 'hidden';
  return focused ? 'active' : 'idle';
}

function createFeaturePoller({ configured, run, delay, immediate = true, timers = {} }) {
  const setTimer = timers.setTimeout || setTimeout;
  const clearTimer = timers.clearTimeout || clearTimeout;
  const delayMs = () => typeof delay === 'function' ? delay() : delay;
  let timer, active = false;
  function schedule() {
    timer = setTimer(tick, delayMs());
    timer?.unref?.();
  }
  async function tick() {
    timer = undefined;
    if (!active || !configured()) { active = false; return; }
    try { await run(); } catch {}
    if (!active || !configured()) { active = false; return; }
    schedule();
  }
  function stop() {
    active = false;
    if (timer) clearTimer(timer);
    timer = undefined;
  }
  return {
    sync() {
      if (!configured()) { stop(); return; }
      if (active) return;
      active = true;
      if (immediate) void tick();
      else schedule();
    },
    stop,
    get running() { return active; },
    get waiting() { return !!timer; },
  };
}

// Reads a page signal, waits, reads again, and calls onStuck if it did not move.
async function watchChange({ read, delayMs, onStuck }) {
  try {
    const before = await read();
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (await read() === before) onStuck();
  } catch {}
}

// `tailscale ip -4` answers this computer's tailnet IPv4, which is the address
// an agent VM uses to SSH back here. The CLI is not always on PATH: on macOS
// it lives inside the app bundle, on Windows under Program Files.
function tailscaleCandidates(platform, programFiles) {
  return platform === 'darwin'
    ? ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', 'tailscale']
    : platform === 'win32'
      ? [`${programFiles || 'C:\\Program Files'}\\Tailscale\\tailscale.exe`, 'tailscale.exe']
      : ['tailscale'];
}
function parseTailscaleSshHost(out, username) {
  const ip = String(out).split('\n').map((line) => line.trim()).find(isTailnetAddress);
  if (!ip) return '';
  const host = `${username}@${ip}`;
  return isSshTarget(host) ? host : '';
}
function tailscaleSshHost({ platform = process.platform, programFiles = process.env.ProgramFiles, username = '', run, exists = fs.existsSync } = {}) {
  if (!username) return '';
  const invoke = run || ((file, args) => execFileSync(file, args, { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }));
  for (const cli of tailscaleCandidates(platform, programFiles)) {
    if ((cli.includes('/') || cli.includes('\\')) && !exists(cli)) continue;
    let out;
    try { out = invoke(cli, ['ip', '-4']); } catch { continue; }
    const host = parseTailscaleSshHost(out, username);
    if (host) return host;
  }
  return '';
}
async function tailscaleSshHostAsync({ platform = process.platform, programFiles = process.env.ProgramFiles, username = '', run, exists = fs.existsSync } = {}) {
  if (!username) return '';
  const invoke = run || ((file, args) => new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', timeout: 3000, windowsHide: true }, (error, stdout) => error ? reject(error) : resolve(stdout));
  }));
  for (const cli of tailscaleCandidates(platform, programFiles)) {
    if ((cli.includes('/') || cli.includes('\\')) && !exists(cli)) continue;
    let out;
    try { out = await invoke(cli, ['ip', '-4']); } catch { continue; }
    const host = parseTailscaleSshHost(out, username);
    if (host) return host;
  }
  return '';
}

const CANVAS_PERMANENT = ['browser', 'screen', 'terminal', 'artifacts'], CANVAS_TEMPORARY = ['settings', 'cron'];
// An explicit choice stands; native only while it has an address and key, else it
// falls back like no choice. Otherwise Telegram, until Hermes Desktop is configured and answers.
function resolveChatSurface(choice, webappStatus, nativeConfigured = false) {
  if (choice === 'native' && nativeConfigured) return 'native';
  if (choice === 'telegram' || choice === 'hermes-desktop') return choice;
  return ['reachable', 'needs-link', 'sign-in', 'ready'].includes(webappStatus) ? 'hermes-desktop' : 'telegram';
}
// What a chat row can switch to: Telegram for a Telegram bot, Hermes Desktop once it has an
// address (reachable or not), native once it has an address and key.
function usableSurfaces({ telegram = true, webapp = false, nativeConfigured = false } = {}) {
  return ['telegram', 'hermes-desktop', 'native'].filter((surface) => ({ telegram, 'hermes-desktop': webapp, native: nativeConfigured })[surface]);
}
// A bot's own choice while it is usable, else the global setting. A linked bot may open the
// global Hermes choice even before its address works; an unlinked bot never inherits it. A row
// without Telegram takes its first usable surface instead. Nothing here writes the choice.
function surfaceForBot(choice, globalChoice, context = {}) {
  const usable = usableSurfaces(context);
  if (usable.includes(choice)) return choice;
  const fallback = resolveChatSurface(globalChoice, context.webappStatus, !!context.nativeConfigured);
  if (fallback === 'hermes-desktop' && context.webappLinked) return fallback;
  if (usable.includes(fallback)) return fallback;
  return usable.includes('telegram') ? 'telegram' : usable[0] || fallback;
}
// Bot/profile names line up after case and punctuation are dropped; server profile names may carry
// one leading gb-. Exactly one candidate may match, or the bot stays unlinked.
const normalizeHermesLinkName = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
function matchingHermesProfile(botName, profiles) {
  const wanted = normalizeHermesLinkName(botName);
  if (!wanted || !Array.isArray(profiles)) return '';
  const matches = profiles.filter((profile) => normalizeHermesLinkName(String(profile || '').replace(/^gb-/i, '')) === wanted);
  return matches.length === 1 ? String(matches[0]).trim() : '';
}
// A stored link is enough while the gateway's served set is unknown (an older Hermes or a single-profile
// gateway reports none). Once the set is known, a missing profile must never fall back to another one.
function servedHermesProfile(profile, profiles) {
  const name = String(profile || '').trim();
  if (!name) return '';
  return !Array.isArray(profiles) || profiles.includes(name) ? name : '';
}
// A bot's flags for each gateway row: unread in Telegram or in its native conversation; waiting on an open
// approval or question there, or (on every row) on a tab handed back to you.
function inboxRow({ bot, surface, native, handback = false, gateways = [] }) {
  const row = (unread, waiting = false, preview = '') => ({ unread, waiting: waiting || !!handback, preview });
  return { surface, gateways, rows: { telegram: row(!!bot?.unread), 'hermes-desktop': row(false), native: row(!!native?.unread, !!native?.waiting, native?.preview || '') } };
}
// The Canvas strip: four permanent tabs (Artifacts needs Hermes Desktop pages), plus Bot settings and Cron
// jobs together, only while one of them is the page open.
function canvasStripTabs(canvasTab, webappCanvas) {
  return [...CANVAS_PERMANENT.filter((tab) => tab !== 'artifacts' || webappCanvas), ...(webappCanvas && CANVAS_TEMPORARY.includes(canvasTab) ? ['settings', 'cron'] : [])];
}
// Per-bot memory keeps only bots that still exist, and the built-in Hermes row.
const keepBots = (map, ids) => Object.fromEntries(Object.entries(map || {}).filter(([id]) => id === 'hermes' || ids.includes(id)));
// Markdown to one plain line for a row preview.
const plainLine = (text) => String(text || '').replace(/```[\s\S]*?(```|$)/g, ' ').replace(/^::.*$/gm, ' ').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/^\s*\|?[\s:|-]*-{3,}[\s:|-]*$/gm, ' ').replace(/[#>*_`|~]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
// A window.open from the embedded Hermes Desktop that may become a window of its own: an http(s) address on the Webapp's origin.
function sameOriginWindow(url, origin) {
  try { const parsed = new URL(url); return /^https?:$/.test(parsed.protocol) && parsed.origin === origin; } catch { return false; }
}

// Movement-only pointer feed: sends only when coordinates change, slows polling
// after the pointer stays still, and stops its timer completely while hidden.
function createPointerFeed({ activeMs = 50, idleMs = 100, stillAfterMs = 2500, now = Date.now, read, send }) {
  let timer, last = null, lastMovedAt = 0, visible = false, stopped = false;
  function schedule(delay) {
    clearTimeout(timer);
    timer = undefined;
    if (!visible || stopped) return;
    timer = setTimeout(tick, delay);
    timer.unref?.();
  }
  function tick() {
    timer = undefined;
    if (!visible || stopped) return;
    const point = read();
    if (!point) { visible = false; return; }
    const ts = now();
    const moved = !last || Math.abs(point.x - last.x) >= 0.5 || Math.abs(point.y - last.y) >= 0.5;
    if (moved) { last = point; lastMovedAt = ts; send(point); }
    schedule(ts - lastMovedAt >= stillAfterMs ? idleMs : activeMs);
  }
  return {
    setVisible(next) {
      const want = Boolean(next);
      if (want === visible) return;
      visible = want;
      if (!visible) { clearTimeout(timer); timer = undefined; }
      else if (!stopped) { lastMovedAt = now(); schedule(activeMs); }
    },
    stop() { stopped = true; visible = false; clearTimeout(timer); timer = undefined; },
    get running() { return Boolean(timer); },
  };
}

module.exports = { sameOriginWindow, queueWithDeadline, resolveChatSurface, usableSurfaces, surfaceForBot, matchingHermesProfile, servedHermesProfile, inboxRow, canvasStripTabs, keepBots, plainLine, writePrivateJson, normalizePreferences, coalesce, createSaver, createRetry, hostAllowed, fileUrlMatches, linuxTrayUsable, pollTier, watchChange, tailscaleSshHost, tailscaleSshHostAsync, createPointerFeed, createFeaturePoller };
