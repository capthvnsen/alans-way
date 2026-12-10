'use strict';
// End-to-end user walk of the real renderer in a hidden throwaway window.
// Loopback fixtures only: no accounts, no external pages, no real agent machine.
// Run hidden from desktop/: env -u ELECTRON_RUN_AS_NODE node test/run-hidden.cjs test:walk-browser
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const electron = require('electron');

if (!process.versions.electron) throw new Error('Run through electron, hidden by test/run-hidden.cjs.');

const { app, BrowserWindow, webContents } = electron;
const { prepareFixture, quitFixture } = require('./electron-fixture.cjs');
const { resizeWindow } = require('./window-fixture.cjs');
const { createMock } = require('./native-chat-mock.cjs');

const profile = process.env.HERMES_TEST_PROFILE || process.env.HERMES_WORKSPACE_DATA || fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-walk-browser-'));
process.env.HERMES_WORKSPACE_ALLOW_LOOPBACK = '1';
prepareFixture(profile);
// Human downloads must never write into this machine's real Downloads folder or
// invite a native save panel in hidden mode; the fixture saves them in-profile.
fs.mkdirSync(path.join(profile, 'downloads'), { recursive: true });
app.setPath('downloads', path.join(profile, 'downloads'));
// The shared boundary blanket-refuses Electron net.fetch; this walk is allowed
// loopback fixtures, so restore that one loopback-only path before loading main.
const realNetFetch = electron.net.fetch;
const realNetRequest = electron.net.request;
// Sessions exist only after ready. Slip one capture ahead of the shared boundary's
// own ready callback so the walk can re-register a loopback-aware webRequest gate
// through the original Electron method rather than weakening the fixture.
const realWhenReady = app.whenReady.bind(app);
const originalBeforeRequest = new Map();
app.whenReady = () => realWhenReady().then(() => {
  for (const item of [electron.session.defaultSession, electron.session.fromPartition('persist:browser'), electron.session.fromPartition('persist:telegram')]) {
    if (!originalBeforeRequest.has(item)) originalBeforeRequest.set(item, item.webRequest.onBeforeRequest);
  }
});
const boundary = require('./settings-fixture-boundaries.cjs')();
app.whenReady = realWhenReady;
const loopbackTarget = target => {
  try { return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(new URL(typeof target === 'string' ? target : target?.url || '').hostname); }
  catch { return false; }
};
electron.net.request = (target, ...args) => {
  if (loopbackTarget(target)) return realNetRequest(target, ...args);
  boundary.push({ boundary: 'net.request', target: String(typeof target === 'string' ? target : target?.url || '') });
  throw Error('Walk fixture forbids external net.request.');
};
electron.net.fetch = (target, ...args) => loopbackTarget(target)
  ? realNetFetch(target, ...args)
  : Promise.reject(Error('Walk fixture forbids external net.fetch.'));

// The boot tail would otherwise probe and run the host's real update tooling.
require('../src/vm-update.cjs').createVmUpdater = () => ({
  checkVm: async () => ({ ok: false, error: 'Fixture has no update target.' }),
  updateVm: async () => ({ ok: false, error: 'Fixture has no update target.' }),
  updatePluginsVm: async () => ({ ok: false, error: 'Fixture has no update target.' }),
  hermesUpdateVm: async () => ({ ok: false, error: 'Fixture has no update target.' }),
  doctorVm: async () => ({ ok: false, error: 'Fixture has no update target.' }),
});
// Canvas Terminal normally owns a host pty. This fixture keeps the real xterm and
// renderer path but replaces only the process transport with an in-memory shell.
const terminalModule = require('../src/terminal.cjs');
terminalModule.createTerminals = ({ onData = () => {}, onExit = () => {} } = {}) => {
  const sessions = new Map();
  const emit = (id, text) => setTimeout(() => { if (sessions.has(id)) onData(id, text); }, 30).unref?.();
  return {
    ids: () => [...sessions.keys()],
    start(id) {
      if (sessions.has(id)) return { ok: true };
      sessions.set(id, { buffer: '' });
      emit(id, 'fixture-terminal ready\r\nfixture$ ');
      return { ok: true };
    },
    input(id, data) {
      if (!sessions.has(id) || typeof data !== 'string') return;
      if (data === '\r') emit(id, '\r\nfixture$ ');
      else emit(id, data.replace(/[\r\n]/g, ''));
    },
    resize() {},
    kill(id) { if (sessions.delete(id)) onExit(id, 'user'); },
    killAll() { sessions.clear(); },
    keepOnly(ids) { for (const id of this.ids()) if (!ids.includes(id)) this.kill(id); },
  };
};

const KEY = 'mock-key-0000000000000001';
const mockReady = createMock({ key: KEY }).listen();
const outRoot = fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
const out = fs.mkdtempSync(path.join(outRoot, 'walk-browser-'));
console.log(`WALK_OUT ${out}`);

const esc = value => String(value).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
const page = (title, body) => `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title><style>body{font:18px system-ui;margin:24px;background:white;color:#111}a{color:#064fc2}button{font:inherit;padding:8px}</style>${body}`;
const LONG_TITLE = 'A very long fixture page title that should fade or ellipsize before the tab close control';
let flakyBroken = true;

function sendHtml(res, status, html) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/') return sendHtml(res, 200, page('Walk index', '<main><h1>Walk index</h1><p>First fixture page.</p><a href="/next">Go to next page</a></main>'));
  if (url.pathname === '/next') return sendHtml(res, 200, page('Walk next', '<main><h1>Walk next</h1><p>Second fixture page.</p><a href="/">Back</a></main>'));
  if (url.pathname === '/short') return sendHtml(res, 200, page('Short', '<main><h1>Short title page</h1></main>'));
  if (url.pathname === '/long') return sendHtml(res, 200, page(LONG_TITLE, '<main><h1>Long title page</h1></main>'));
  if (url.pathname === '/flaky') {
    if (flakyBroken) { req.socket.destroy(); return; }
    return sendHtml(res, 200, page('Recovered fixture', '<main><h1>Recovered fixture</h1><p>The reload recovered.</p></main>'));
  }
  if (url.pathname === '/download') return sendHtml(res, 200, page('Download fixture', `<main><h1>Download fixture</h1><a id="file" href="/walk-file.txt" download="walk-file.txt">Download walk file</a></main>`));
  if (url.pathname === '/walk-file.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="walk-file.txt"' });
    return res.end('browser walk download fixture\n');
  }
  sendHtml(res, 404, page('Missing fixture', '<main><h1>Missing fixture</h1></main>'));
});

function webappPage(body = '') {
  return `<!doctype html><meta charset="utf-8"><title>Hermes Desktop fixture</title><style>body{font:16px system-ui;margin:24px}</style><main><h1>Hermes Desktop fixture</h1><p id="route">route</p>${body}</main><script>function paint(){document.getElementById('route').textContent='Route '+location.hash;document.title='Hermes '+(location.hash||'home')}addEventListener('hashchange',paint);paint()</script>`;
}
const webappServer = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ version: 'fixture-webapp', auth_required: true }));
  }
  sendHtml(res, 200, webappPage());
});

// A minimal RFB 3.8 server over a binary WebSocket: enough for noVNC to finish
// negotiation, connect, request a frame and paint one opaque 64x64 frame.
function wsAccept(key) {
  return crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}
function wsFrame(data, opcode = 2) {
  data = Buffer.isBuffer(data) ? data : Buffer.from(data);
  let head;
  if (data.length < 126) head = Buffer.from([0x80 | opcode, data.length]);
  else if (data.length < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(data.length, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(data.length), 2); }
  return Buffer.concat([head, data]);
}
function wsMessages(socket, onMessage) {
  let buffer = Buffer.alloc(0);
  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const opcode = buffer[0] & 0x0f, masked = !!(buffer[1] & 0x80);
      let length = buffer[1] & 0x7f, offset = 2;
      if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
      else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); offset = 10; }
      const maskLength = masked ? 4 : 0;
      if (buffer.length < offset + maskLength + length) return;
      let payload = buffer.subarray(offset + maskLength, offset + maskLength + length);
      if (masked) {
        const mask = buffer.subarray(offset, offset + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }
      buffer = buffer.subarray(offset + maskLength + length);
      if (opcode === 8) { socket.end(); return; }
      if (opcode === 9) { socket.write(wsFrame(payload, 10)); continue; }
      if (opcode === 1 || opcode === 2) onMessage(Buffer.from(payload));
    }
  });
}
function serverInit() {
  const name = Buffer.from('Fixture VNC');
  const packet = Buffer.alloc(24 + name.length);
  packet.writeUInt16BE(64, 0); packet.writeUInt16BE(64, 2);
  packet[4] = 32; packet[5] = 24; packet[6] = 0; packet[7] = 1;
  packet.writeUInt16BE(255, 8); packet.writeUInt16BE(255, 10); packet.writeUInt16BE(255, 12);
  packet[14] = 16; packet[15] = 8; packet[16] = 0;
  packet.writeUInt32BE(name.length, 20);
  name.copy(packet, 24);
  return packet;
}
function framebufferUpdate() {
  const pixels = Buffer.alloc(64 * 64 * 4);
  for (let i = 0; i < pixels.length; i += 4) { pixels[i] = 18; pixels[i + 1] = 18; pixels[i + 2] = 18; pixels[i + 3] = 255; }
  const packet = Buffer.alloc(4 + 12 + pixels.length);
  packet[0] = 0; packet.writeUInt16BE(1, 2);
  packet.writeUInt16BE(0, 4); packet.writeUInt16BE(0, 6); packet.writeUInt16BE(64, 8); packet.writeUInt16BE(64, 10);
  packet.writeInt32BE(0, 12);
  pixels.copy(packet, 16);
  return packet;
}
function rfbSession(socket) {
  const send = data => socket.write(wsFrame(data));
  let buffer = Buffer.alloc(0), phase = 'version';
  const frame = framebufferUpdate();
  send(Buffer.from('RFB 003.008\n'));
  wsMessages(socket, data => {
    buffer = Buffer.concat([buffer, data]);
    for (;;) {
      if (phase === 'version') {
        if (buffer.length < 12) return;
        buffer = buffer.subarray(12); phase = 'security'; send(Buffer.from([1, 1])); continue;
      }
      if (phase === 'security') {
        if (buffer.length < 1) return;
        buffer = buffer.subarray(1); phase = 'init'; const ok = Buffer.alloc(4); ok.writeUInt32BE(0, 0); send(ok); continue;
      }
      if (phase === 'init') {
        if (buffer.length < 1) return;
        buffer = buffer.subarray(1); phase = 'client'; send(serverInit()); continue;
      }
      if (!buffer.length) return;
      const type = buffer[0];
      let length = 0;
      if (type === 0) length = 20;
      else if (type === 2) { if (buffer.length < 4) return; length = 4 + buffer.readUInt16BE(2) * 4; }
      else if (type === 3) length = 10;
      else if (type === 4) length = 8;
      else if (type === 5) length = 6;
      else if (type === 6) { if (buffer.length < 8) return; length = 8 + buffer.readUInt32BE(4); }
      else { buffer = buffer.subarray(1); continue; }
      if (buffer.length < length) return;
      const message = buffer.subarray(0, length);
      buffer = buffer.subarray(length);
      if (type === 3) send(frame);
      void message;
    }
  });
}
const rfbServer = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
rfbServer.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) return socket.destroy();
  const protocol = String(req.headers['sec-websocket-protocol'] || '').split(',').map(item => item.trim()).includes('binary') ? 'Sec-WebSocket-Protocol: binary\r\n' : '';
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + wsAccept(key) + '\r\n' + protocol + '\r\n');
  socket.on('error', () => {});
  rfbSession(socket);
});
server.listen(0, '127.0.0.1');
webappServer.listen(0, '127.0.0.1');
rfbServer.listen(0, '127.0.0.1');

const bots = [1, 2, 3, 4, 5].map(n => ({ id: `42${n}`, isBot: true, name: `Walk Bot ${n}`, username: `walk_bot_${n}` }));
fs.writeFileSync(path.join(profile, 'preferences.json'), JSON.stringify({
  onboarded: true, preview: false, autoTakeover: false,
  bots, order: bots.map(bot => bot.id), hidden: [], selectedBotId: bots[0].id,
}));

require('../src/main.cjs');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(read, why, ms = 20000) {
  const end = Date.now() + ms;
  let value, lastError;
  for (;;) {
    try { value = await read(); lastError = null; } catch (error) { lastError = error; }
    if (value) return value;
    if (Date.now() > end) {
      const error = new Error(`Timed out: ${why}${lastError ? ` (${lastError.message})` : ''}`);
      error.harness = true;
      throw error;
    }
    await sleep(40);
  }
}
function listenReady(item, name) {
  return item.address() ? Promise.resolve() : new Promise((resolve, reject) => {
    item.once('listening', resolve);
    item.once('error', reject);
    setTimeout(() => reject(new Error(`${name} did not listen`)), 5000).unref();
  });
}
function trim(value, depth = 0) {
  if (typeof value === 'string') return value.length > 900 ? value.slice(0, 900) + `…[${value.length} chars]` : value;
  if (Array.isArray(value)) return value.slice(0, 24).map(item => trim(item, depth + 1)).concat(value.length > 24 ? [`…${value.length - 24} more`] : []);
  if (value && typeof value === 'object' && depth < 5) return Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, item]) => [key, trim(item, depth + 1)]));
  return value;
}
function check(condition, message, details) {
  if (!condition) {
    const error = new Error(message);
    error.details = trim(details);
    error.harness = true;
    throw error;
  }
}
function finding(message, expected, actual, source) {
  const error = new Error(message);
  error.finding = true;
  error.expected = expected;
  error.actual = trim(actual);
  error.source = source;
  return error;
}
function expectUser(condition, message, expected, actual, source) {
  if (!condition) throw finding(message, expected, actual, source);
}

let win, shell, base, webappUrl, remoteUrl;
const results = [];
let shotSeq = 0;

async function settle(ms = 140) { await sleep(ms); }
async function shot(name) {
  await settle(90);
  const image = await shell.capturePage(undefined, { stayHidden: true });
  check(image && !image.isEmpty(), 'window screenshot painted nothing');
  const file = path.join(out, `${String(++shotSeq).padStart(2, '0')}-${name}.png`);
  fs.writeFileSync(file, image.toPNG());
  const size = image.getSize();
  return { path: file, width: size.width, height: size.height };
}
async function step(name, fn, screenshot = true) {
  const started = performance.now();
  const row = { step: name, status: 'PASS', ms: 0, message: '', expected: '', actual: null, source: '', data: null, screenshot: null };
  try {
    row.data = trim(await fn());
  } catch (error) {
    row.status = error?.finding ? 'FINDING' : 'FAIL';
    row.message = error?.message || String(error);
    row.expected = error?.expected || '';
    row.actual = error?.actual ?? error?.details ?? null;
    row.source = error?.source || '';
  }
  row.ms = Math.round(performance.now() - started);
  if (screenshot) {
    try { row.screenshot = await shot(name.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase()); }
    catch (error) { row.captureError = error.message; }
  }
  results.push(row);
  console.log(`${row.status === 'PASS' ? 'PASS' : row.status}: ${name}${row.message ? ` — ${row.message}` : ''}${row.screenshot ? ` [${row.screenshot.path}]` : ''}`);
  return row;
}
async function js(code) {
  return shell.executeJavaScript(code, true);
}
async function state() {
  return js('window.workspace && window.workspace.getState && window.workspace.getState()');
}
async function activeInfo() {
  const current = await state();
  return { state: current, tab: current?.tabs?.find(item => item.id === current.activeTabId && item.host === current.hostLabel) || null };
}
async function waitActive(predicate, why, ms = 15000) {
  return until(async () => {
    const info = await activeInfo();
    return info.tab && predicate(info) ? info : null;
  }, why, ms);
}
async function waitState(predicate, why, ms = 15000) {
  return until(async () => {
    const current = await state();
    return current && predicate(current) ? current : null;
  }, why, ms);
}
async function click(selector) {
  const clicked = await js(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node) return false; if (typeof node.focus === 'function') node.focus({ preventScroll: true }); node.click(); return true; })()`);
  check(clicked, `missing clickable node ${selector}`);
}
async function submitAddress(url) {
  await js(`(() => {
    const input = document.getElementById('address');
    input.focus();
    input.value = ${JSON.stringify(url)};
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    document.getElementById('address-form').requestSubmit();
  })()`);
}
async function openTabByButton() {
  const before = (await state()).tabs.length;
  await click('#new-tab');
  await waitState(current => current.tabs.length > before && current.activeTabId && current.canvasTab === 'browser', 'new tab button creates and activates a tab');
}
async function waitUrl(url, why = `active tab reaches ${url}`) {
  return waitActive(info => info.tab.url === url && !info.tab.loading && !info.tab.error, why);
}
async function tabDom(tabId) {
  return js(`(() => {
    const row = document.querySelector('#tabs .tab[data-tab-id=${JSON.stringify(tabId)}]');
    if (!row) return null;
    return {
      text: row.textContent,
      className: row.className,
      marker: row.querySelector('.tab-agent-marker')?.textContent || '',
      agentCursor: !!row.querySelector('.tab-agent-cursor'),
      title: row.querySelector('.tab-title')?.textContent || '',
    };
  })()`);
}
async function measureActiveTitle() {
  return js(`(() => {
    const tab = document.querySelector('#tabs .tab.active');
    if (!tab) return null;
    const title = tab.querySelector('.tab-title'), close = tab.querySelector('.tab-close');
    if (!title || !close) return { missing: true, html: tab.innerHTML };
    const tr = title.getBoundingClientRect(), cr = close.getBoundingClientRect();
    const computed = getComputedStyle(title);
    const canvas = document.createElement('canvas').getContext('2d');
    canvas.font = computed.font;
    const inkWidth = canvas.measureText(title.textContent || '').width;
    const visibleWidth = Math.min(title.scrollWidth, tr.width);
    const textEnd = tr.left + Math.min(inkWidth, visibleWidth);
    return {
      text: title.textContent,
      titleLeft: tr.left, titleRight: tr.right, closeLeft: cr.left, closeRight: cr.right,
      clientWidth: title.clientWidth, scrollWidth: title.scrollWidth, inkWidth,
      closeDisplay: getComputedStyle(close).display, closeOpacity: getComputedStyle(close).opacity,
      titleBoxOverlapsClose: tr.right > cr.left + 0.5,
      visibleTextOverlapsClose: textEnd > cr.left + 0.5,
      hiddenText: title.scrollWidth > title.clientWidth + 1,
      mask: computed.webkitMaskImage || computed.maskImage,
    };
  })()`);
}
async function clickTab(tabId) {
  await click(`#tabs .tab[data-tab-id="${tabId}"] .tab-select`);
  await waitState(current => current.activeTabId === tabId && current.canvasTab === 'browser', `switch to tab ${tabId}`);
}
async function layoutMetrics() {
  return js(`(() => {
    const box = id => { const node = document.getElementById(id); if (!node) return null; const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, hidden: node.classList.contains('hidden') }; };
    const canvas = [...document.querySelectorAll('#canvas-tabs [data-canvas]')].filter(node => !node.hidden).map(node => node.dataset.canvas);
    return {
      viewport: [innerWidth, innerHeight], sidebar: document.querySelector('.sidebar')?.getBoundingClientRect().width,
      chat: document.querySelector('.chat-pane')?.getBoundingClientRect().width,
      workspace: document.querySelector('.workspace-pane')?.getBoundingClientRect().width,
      browserSlot: box('browser-slot'), canvasTabs: box('canvas-tabs'), visibleCanvas: canvas,
      browserHidden: document.getElementById('shell').classList.contains('browser-hidden'),
      bodyOverflow: document.documentElement.scrollWidth > innerWidth + 1,
    };
  })()`);
}
async function remoteDom() {
  const remote = webContents.getAllWebContents().find(contents => contents.getURL().endsWith('/remote.html'));
  if (!remote) return null;
  return remote.executeJavaScript(`({
    emptyHidden: document.getElementById('remote-empty').classList.contains('hidden'),
    title: document.getElementById('remote-title').textContent,
    message: document.getElementById('remote-message').textContent,
    hint: document.getElementById('remote-hint').textContent,
    connected: document.getElementById('connection-dot').classList.contains('connected'),
    canvas: (() => { const c = document.querySelector('#screen canvas'); return c ? { width: c.width, height: c.height } : null; })(),
  })`, true);
}
async function canvasPageContents(page) {
  return until(() => webContents.getAllWebContents().find(contents => {
    try { return new URL(contents.getURL()).hash === `#/${page}`; } catch { return false; }
  }), `Hermes canvas ${page} webContents`);
}
async function overflowMetrics() {
  return js(`(() => {
    const card = document.querySelector('.modal-card');
    if (!card) return { open: false, offenders: [], scrollWidth: 0, clientWidth: 0 };
    const outer = card.getBoundingClientRect();
    const offenders = [];
    for (const node of document.querySelectorAll('#modal-body button, #modal-body input, #modal-body select, #modal-body textarea, #modal-body h2, #modal-body h3, #modal-body p, #modal-body .settings-section, #modal-body .settings-navigation')) {
      const r = node.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      if (r.right > outer.right + 2 || r.left < outer.left - 2) offenders.push({ tag: node.tagName, cls: node.className, text: (node.textContent || '').trim().slice(0, 60), left: r.left, right: r.right });
      if (offenders.length >= 8) break;
    }
    const content = document.getElementById('settings-content');
    return { open: true, offenders, scrollWidth: content?.scrollWidth || 0, clientWidth: content?.clientWidth || 0, horizontal: (content?.scrollWidth || 0) > (content?.clientWidth || 0) + 2 };
  })()`);
}
async function resize(width, height) {
  await resizeWindow(win, width, height);
  await settle(240);
}
async function configureFixtures() {
  const mock = await mockReady;
  for (const item of [electron.session.defaultSession, electron.session.fromPartition('persist:browser'), electron.session.fromPartition('persist:telegram')]) {
    if (item.__walkLoopbackGate) continue;
    item.__walkLoopbackGate = true;
    const original = originalBeforeRequest.get(item);
    if (typeof original === 'function') original.call(item.webRequest, (details, done) => {
      const target = details.url || '';
      const local = /^[a-z]+:\/\/(127\.0\.0\.1|localhost)(:|\/)/i.test(target);
      if (/^(https?|wss?):/.test(target) && !local) { boundary.push({ boundary: 'webRequest', target }); return done({ cancel: true }); }
      return done({});
    });
  }
  base = `http://127.0.0.1:${server.address().port}`;
  webappUrl = `http://127.0.0.1:${webappServer.address().port}`;
  remoteUrl = `http://127.0.0.1:${rfbServer.address().port}/vnc.html`;
  await js(`workspace.command('settings', {
    nativeChatUrl: ${JSON.stringify(mock.url)}, nativeChatKey: ${JSON.stringify(KEY)}, nativeTransport: 'sse',
    hermesWebappUrl: ${JSON.stringify(webappUrl)}, remoteUrl: ${JSON.stringify(remoteUrl)}, remotePlatform: 'linux'
  })`);
  await waitState(current => current.nativeChat?.configured, 'native chat fixture configured');
  await js(`workspace.command('settings', { chatSurface: 'native' })`);
  await waitState(current => current.webappCanvas === true, 'Hermes Desktop fixture usable for canvas');
}

async function runWalk() {
  win = BrowserWindow.getAllWindows().find(item => !item.isDestroyed() && item.webContents.getURL().endsWith('/index.html')) || BrowserWindow.getAllWindows()[0];
  shell = win.webContents;
  await until(() => js('!!window.workspace').catch(() => false), 'workspace bridge in renderer');
  await resize(1120, 680);
  await configureFixtures();

  await step('00 boot shell and fixtures', async () => {
    const current = await waitState(item => item.bots.length === 5 && item.selectedBotId === bots[0].id, 'five fixture bots in boot state');
    const layout = await layoutMetrics();
    expectUser(layout.viewport[0] === 1120 && layout.viewport[1] === 680, 'window did not reach its minimum size for the walk', '1120x680 at the minimum-size pass', layout, 'test/walk-browser-electron.cjs');
    return { bots: current.bots.map(bot => bot.name), viewport: layout.viewport, webappStatus: current.webappStatus, remoteUrl: current.remoteUrl };
  });

  let firstTab = '';
  await step('A1 new tab and navigate by typed URL', async () => {
    await openTabByButton();
    const created = await activeInfo();
    firstTab = created.tab.id;
    await submitAddress(`${base}/`);
    const loaded = await waitUrl(`${base}/`, 'typed URL loads in first tab');
    const address = await js('document.getElementById("address").value');
    expectUser(address === `${base}/`, 'address bar does not show the loaded page URL', `${base}/`, { address, tab: loaded.tab.url }, 'src/renderer.js:557');
    return { tab: firstTab, title: loaded.tab.title, url: loaded.tab.url, address };
  });

  await step('A2 back forward and reload', async () => {
    await submitAddress(`${base}/next`);
    await waitUrl(`${base}/next`, 'second page loads');
    await click('#back');
    await waitUrl(`${base}/`, 'back returns to first page');
    await click('#forward');
    await waitUrl(`${base}/next`, 'forward returns to second page');
    await click('#reload');
    const reloaded = await waitUrl(`${base}/next`, 'reload keeps second page');
    const address = await js('document.getElementById("address").value');
    expectUser(address === `${base}/next`, 'address bar is wrong after navigation history commands', `${base}/next`, address, 'src/renderer.js:557');
    return { url: reloaded.tab.url, title: reloaded.tab.title, address };
  });

  let secondTab = '';
  await step('A3 second tab switch and close', async () => {
    await openTabByButton();
    secondTab = (await activeInfo()).tab.id;
    await submitAddress(`${base}/short`);
    await waitUrl(`${base}/short`, 'short page loads in second tab');
    await clickTab(firstTab);
    const firstAddress = await js('document.getElementById("address").value');
    expectUser(firstAddress === `${base}/next`, 'address bar did not restore the first tab URL after switching', `${base}/next`, firstAddress, 'src/renderer.js:557');
    await clickTab(secondTab);
    const secondAddress = await js('document.getElementById("address").value');
    expectUser(secondAddress === `${base}/short`, 'address bar did not restore the second tab URL after switching', `${base}/short`, secondAddress, 'src/renderer.js:557');
    await click(`#tabs .tab[data-tab-id="${secondTab}"] .tab-close`);
    await waitState(current => !current.tabs.some(item => item.id === secondTab), 'second tab closes');
    const after = await activeInfo();
    expectUser(after.tab?.id === firstTab, 'closing the active tab did not leave the remaining first tab active', firstTab, { active: after.tab?.id, tabs: (await state()).tabs.map(item => item.id) }, 'src/main.cjs:closeTab');
    return { closed: secondTab, active: after.tab?.id, firstAddress, secondAddress };
  });

  await step('A4 pin a tab affordance', async () => {
    const dom = await js(`(() => ({
      tabButtons: [...document.querySelectorAll('#tabs .tab button')].map(node => ({ text: node.textContent.trim(), label: node.getAttribute('aria-label') || node.title || '' })),
      menuButtons: [...document.querySelectorAll('#tabs-panel button, #toolbar-menu #pin-tab')].map(node => node.textContent.trim()),
      hasPinText: document.getElementById('tabs').textContent.includes('Pin'),
    }))()`);
    const pin = dom.tabButtons.find(item => /pin/i.test(item.text + item.label)) || dom.menuButtons.find(item => /pin/i.test(item));
    expectUser(!!pin, 'no Pin or Unpin affordance on a tab, in the tab list or in the toolbar menu', 'a user can pin a browser tab', dom, 'src/renderer.js:222');
    return dom;
  });

  await step('A5 failed page shows error and reload recovers', async () => {
    flakyBroken = true;
    await submitAddress(`${base}/flaky`);
    const failed = await waitActive(info => !!info.tab.error, 'failed fixture surfaces an error state');
    const banner = await js(`({
      hidden: document.getElementById('browser-error-banner').classList.contains('hidden'),
      text: document.getElementById('browser-error-text').textContent,
    })`);
    expectUser(!banner.hidden && !!banner.text, 'the failed page did not show the browser error banner', 'visible browser error banner with a recovery action', { tabError: failed.tab.error, banner }, 'src/renderer.js:558');
    flakyBroken = false;
    await click('#browser-error-reload');
    const recovered = await waitActive(info => info.tab.url === `${base}/flaky` && !info.tab.error && !info.tab.loading, 'reload recovers failed fixture');
    const gone = await js('document.getElementById("browser-error-banner").classList.contains("hidden")');
    expectUser(gone, 'the error banner remained after the page recovered', 'error banner hidden after successful reload', { tab: recovered.tab, hidden: gone }, 'src/renderer.js:558');
    return { error: failed.tab.error, banner, recoveredTitle: recovered.tab.title, bannerHiddenAfterRecovery: gone };
  });

  await step('A6 download starts and appears in Downloads', async () => {
    await submitAddress(`${base}/download`);
    await waitUrl(`${base}/download`, 'download fixture page loads');
    const before = (await state()).downloads.length;
    const target = (await activeInfo()).tab;
    const wc = webContents.getAllWebContents().find(contents => contents.getURL() === `${base}/download` && !contents.isDestroyed());
    check(wc, 'download page webContents not found', { tab: target.id });
    await wc.executeJavaScript('document.getElementById("file").click()', true);
    const current = await waitState(item => item.downloads.length > before && item.downloads.some(download => download.name === 'walk-file.txt' && download.state === 'completed'), 'walk file finishes downloading', 10000);
    await click('#toolbar-more');
    await settle(60);
    await click('#downloads-button');
    await settle(80);
    const menu = await js(`({
      hidden: document.getElementById('downloads-menu').classList.contains('hidden'),
      text: document.getElementById('downloads-menu').textContent,
    })`);
    expectUser(!menu.hidden && menu.text.includes('walk-file.txt'), 'the finished download is not visible in the Downloads menu', 'walk-file.txt listed in Downloads', menu, 'src/renderer.js:409');
    await js('document.body.click()');
    return { download: current.downloads.find(item => item.name === 'walk-file.txt'), menu };
  });

  await step('A7 long tab title is not covered by close button', async () => {
    await submitAddress(`${base}/long`);
    await waitUrl(`${base}/long`, 'long-title fixture loads');
    await settle(180);
    const measured = await measureActiveTitle();
    expectUser(measured && !measured.titleBoxOverlapsClose, 'the long tab title box extends underneath the close button', 'title layout reserves room for the close button', measured, 'src/style.css:168');
    return measured;
  });

  await step('A8 short tab title is not covered by close button', async () => {
    await submitAddress(`${base}/short`);
    await waitUrl(`${base}/short`, 'short-title fixture loads');
    await settle(180);
    const measured = await measureActiveTitle();
    expectUser(measured && !measured.visibleTextOverlapsClose && !measured.titleBoxOverlapsClose, 'the close button covers the end of the short title on the active tab', 'short title text ends before the close button', measured, 'src/style.css:168');
    return measured;
  });

  await step('B1 give tab to bot and take it back', async () => {
    const beforeDom = await tabDom(firstTab);
    const beforeButton = await js('document.getElementById("control-button").textContent');
    expectUser(/^Give to /.test(beforeButton), 'toolbar control button does not offer to give the tab to the selected bot', 'button label starts with Give to', { beforeButton, beforeDom }, 'src/renderer.js:browserControlState');
    await click('#control-button');
    const agent = await waitActive(info => info.tab.id === firstTab && info.tab.controller === 'agent', 'bot takes control of tab');
    const agentButton = await js('document.getElementById("control-button").textContent');
    const agentDom = await tabDom(firstTab);
    expectUser(agentButton === 'Take over', 'toolbar button does not change to Take over while the bot controls the tab', 'Take over', { agentButton, controller: agent.tab.controller }, 'src/renderer.js:browserControlState');
    expectUser(!!agentDom.agentCursor && /\bagent\b/.test(agentDom.className), 'the tab strip does not visibly mark the bot-controlled tab', 'agent cursor marker and agent class on the tab', agentDom, 'src/renderer.js:175');
    await click('#control-button');
    const human = await waitActive(info => info.tab.id === firstTab && info.tab.controller === 'human', 'user takes control back');
    const humanButton = await js('document.getElementById("control-button").textContent');
    const humanDom = await tabDom(firstTab);
    expectUser(/^Give to /.test(humanButton), 'control did not return to the user as a Give action', 'button returns to Give to …', { humanButton, controller: human.tab.controller }, 'src/renderer.js:browserControlState');
    expectUser(!humanDom.agentCursor, 'agent cursor marker remained after control returned to the user', 'no agent cursor on a human-controlled tab', humanDom, 'src/renderer.js:206');
    return { beforeButton, agentButton, humanButton, agentDom, humanDom };
  });

  await step('C1 canvas Bot screen opens connected without error', async () => {
    await waitState(current => current.remoteStatus === 'connected', 'RFB fixture reports connected', 12000);
    await click('#canvas-screen');
    const current = await waitState(item => item.canvasTab === 'screen', 'canvas switches to Bot screen');
    const remote = await until(async () => {
      const dom = await remoteDom();
      return dom?.connected && dom.emptyHidden && dom.canvas?.width ? dom : null;
    }, 'remote noVNC canvas paints');
    expectUser(remote.emptyHidden && !/not connected|unable|disconnected/i.test(remote.hint), 'Bot screen shows an error or empty state despite a working viewer fixture', 'connected remote canvas with no error empty state', remote, 'src/remote.js:12');
    return { canvasTab: current.canvasTab, remoteStatus: current.remoteStatus, remote };
  });

  await step('C2 canvas Terminal opens without error', async () => {
    await click('#canvas-terminal');
    const current = await waitState(item => item.canvasTab === 'terminal' && item.terminals.includes(item.selectedBotId), 'canvas Terminal starts for selected bot');
    await until(() => js('!!document.querySelector("#terminal-panel .terminal-host .xterm")').catch(() => false), 'xterm mounts in terminal canvas', 5000).catch(() => null);
    const terminal = await js(`({
      idleHidden: document.getElementById('terminal-idle').classList.contains('hidden'),
      idleText: document.getElementById('terminal-idle-text').textContent,
      panelHidden: document.getElementById('terminal-panel').classList.contains('hidden'),
      hosts: document.querySelectorAll('#terminal-panel .terminal-host').length,
      xterm: !!document.querySelector('#terminal-panel .terminal-host .xterm'),
    })`);
    expectUser(!current.terminalNote && !terminal.panelHidden && terminal.hosts > 0 && terminal.xterm, 'Terminal canvas shows an error or never mounts xterm', 'terminal pane mounted with no error note', { terminal, terminalNote: current.terminalNote }, 'src/renderer.js:renderTerminal');
    return { canvasTab: current.canvasTab, terminals: current.terminals, terminal };
  });

  await step('C3 canvas Artifacts opens without error', async () => {
    await click('#canvas-artifacts');
    await waitState(item => item.canvasTab === 'artifacts', 'canvas switches to Artifacts');
    const wc = await canvasPageContents('artifacts');
    await until(async () => wc.executeJavaScript('document.readyState', true).then(ready => ready === 'complete'), 'artifacts document complete');
    const content = await wc.executeJavaScript(`({ title: document.title, route: document.getElementById('route')?.textContent || '', body: document.body?.innerText || '' })`, true);
    expectUser(/artifacts/i.test(content.route) && !/error|not found/i.test(content.body), 'Artifacts canvas did not open the Hermes artifacts page', 'fixture Hermes page at #/artifacts', content, 'src/main.cjs:193');
    return { url: wc.getURL(), content };
  });

  await step('C4 switching canvas views and back preserves browser page', async () => {
    await clickTab(firstTab);
    const before = await activeInfo();
    check(before.tab, 'browser tab active before canvas switching', { firstTab });
    await click('#canvas-terminal');
    await waitState(item => item.canvasTab === 'terminal', 'back to terminal canvas');
    await click('#canvas-artifacts');
    await waitState(item => item.canvasTab === 'artifacts', 'back to artifacts canvas');
    await clickTab(firstTab);
    const after = await waitActive(info => info.tab.id === firstTab && !info.tab.loading, 'browser tab restored after canvas switches');
    expectUser(after.tab.url === before.tab.url && after.tab.title === before.tab.title, 'the browser page changed while switching canvas views', 'same URL and title after returning to the browser tab', { before: { url: before.tab?.url, title: before.tab?.title }, after: { url: after.tab.url, title: after.tab.title } }, 'src/main.cjs:activateTab');
    return { before: { url: before.tab?.url, title: before.tab?.title }, after: { url: after.tab.url, title: after.tab.title }, canvasTab: (await state()).canvasTab };
  });

  await step('C5 canvas layout holds at minimum window size', async () => {
    await resize(1120, 680);
    await click('#canvas-terminal');
    await waitState(item => item.canvasTab === 'terminal', 'terminal at minimum size');
    const terminalLayout = await layoutMetrics();
    await click('#canvas-artifacts');
    await waitState(item => item.canvasTab === 'artifacts', 'artifacts at minimum size');
    const artifactLayout = await layoutMetrics();
    const expected = ['screen', 'terminal', 'artifacts'];
    const missing = expected.filter(item => !artifactLayout.visibleCanvas.includes(item));
    expectUser(missing.length === 0 && !artifactLayout.bodyOverflow && artifactLayout.workspace > 0, 'canvas strip or workspace overflows at the minimum window size', 'screen, terminal and artifacts visible in the strip with no horizontal overflow', { missing, terminalLayout, artifactLayout }, 'src/style.css:canvas-tabs');
    return { terminalLayout, artifactLayout };
  });

  await step('C6 canvas layout holds at 1440x900', async () => {
    await resize(1440, 900);
    await click('#canvas-terminal');
    await waitState(item => item.canvasTab === 'terminal', 'terminal at 1440x900');
    const layout = await layoutMetrics();
    expectUser(layout.viewport[0] === 1440 && layout.viewport[1] === 900 && !layout.bodyOverflow && layout.workspace > 500, 'layout does not hold at 1440x900', '1440x900 viewport with proportional panes and no horizontal overflow', layout, 'src/style.css:shell');
    return layout;
  });

  await step('D1 rapid bot switching leaves sidebar and chat consistent', async () => {
    await resize(1120, 680);
    await clickTab(firstTab).catch(() => {});
    const sequence = [bots[1].id, bots[2].id, bots[3].id, bots[4].id, bots[2].id];
    for (const id of sequence) await click(`.bot-row[data-bot-id="${id}"] .bot-open`);
    const wanted = sequence.at(-1);
    const wantedName = bots.find(bot => bot.id === wanted).name;
    const current = await waitState(item => (item.chatBotId ?? item.selectedBotId) === wanted, 'selected bot settles after rapid switching');
    await settle(220);
    const ui = await js(`(() => ({
      title: document.getElementById('chat-title').textContent,
      presence: document.getElementById('presence-name').textContent,
      selectedRows: [...document.querySelectorAll('.bot-row.selected')].map(row => row.dataset.botId),
      currentRows: [...document.querySelectorAll('.bot-row .bot-open[aria-current="true"]')].map(row => row.closest('.bot-row').dataset.botId),
    }))()`);
    const consistent = ui.title === wantedName && ui.presence === wantedName && ui.selectedRows.length === 1 && ui.selectedRows[0] === wanted && ui.currentRows[0] === wanted;
    expectUser(consistent, 'sidebar selected row, chat header and presence disagree after rapid bot switching', `all three show ${wantedName} (${wanted})`, { ui, stateSelected: current.chatBotId ?? current.selectedBotId, wanted, wantedName }, 'src/renderer.js:57');
    return { sequence, ui, selected: current.chatBotId ?? current.selectedBotId };
  });

  await step('E1 settings opens at minimum window size', async () => {
    await resize(1120, 680);
    await click('#settings-fallback');
    await until(() => js('!document.getElementById("modal").classList.contains("hidden") && !!document.getElementById("settings-navigation")'), 'settings modal opens');
    const metrics = await overflowMetrics();
    expectUser(metrics.open && metrics.offenders.length === 0 && !metrics.horizontal, 'settings modal overflows when it opens at minimum window size', 'all settings controls inside the modal with no horizontal scrolling', metrics, 'src/style.css:settings-modal');
    return metrics;
  });

  const categories = ['general', 'bots', 'browser', 'recordings', 'computer', 'connections', 'support', 'about'];
  for (const category of categories) {
    await step(`E2 settings category ${category}`, async () => {
      await click(`#settings-category-${category}`);
      await settle(180);
      const metrics = await overflowMetrics();
      const summary = await js(`(() => ({
        selected: document.querySelector('#settings-navigation [aria-selected="true"]')?.dataset.category || '',
        title: document.getElementById('settings-content-title')?.textContent || '',
        sections: [...document.querySelectorAll('#settings-content .settings-section:not([hidden]) h3')].map(node => node.textContent),
      }))()`);
      expectUser(summary.selected === category, 'settings category selection did not land on the requested category', category, summary, 'src/renderer.js:1454');
      expectUser(metrics.offenders.length === 0 && !metrics.horizontal, `settings category ${category} overflows at minimum window size`, 'no horizontal overflow or controls outside the modal', { metrics, summary }, 'src/style.css:settings-modal');
      return { summary, metrics };
    });
  }

  await step('E3 settings closes cleanly', async () => {
    await click('#modal-close');
    await until(() => js('document.getElementById("modal").classList.contains("hidden")'), 'settings modal closes');
    const hidden = await js('document.getElementById("modal").classList.contains("hidden")');
    expectUser(hidden, 'settings modal remained open after Close', 'modal hidden', hidden, 'src/renderer.js:1145');
    return { hidden };
  });

  await step('Z1 network and native boundary audit', async () => {
    const tolerated = item => /web\.telegram\.org/.test(item.target || '')
      || (/^child_process\.(execFile|spawn|exec)$/.test(item.boundary || '') && /tailscale|xcode-select|osascript|sh|ssh|mac-computer/i.test(item.target || ''));
    const unexpected = boundary.filter(item => item.boundary !== 'webContents.focus' && !tolerated(item));
    expectUser(unexpected.length === 0, 'the walk attempted or blocked unexpected external/native access', 'only fixture-tolerated startup probes outside loopback', unexpected, 'test/settings-fixture-boundaries.cjs');
    return { blocked: boundary };
  }, false);
}

app.whenReady().then(async () => {
  try {
    electron.session.fromPartition('persist:browser').on('will-download', (_event, item) => {
      item.setSavePath(path.join(profile, 'downloads', item.getFilename() || 'download'));
    });
    await Promise.all([listenReady(server, 'content fixture'), listenReady(webappServer, 'webapp fixture'), listenReady(rfbServer, 'RFB fixture')]);
    await runWalk();
  } catch (error) {
    results.push({ step: 'fatal harness', status: 'FAIL', ms: 0, message: error?.stack || String(error), expected: '', actual: null, source: '', data: null, screenshot: null });
    console.error(error?.stack || error);
  } finally {
    fs.writeFileSync(path.join(out, 'walk-results.json'), JSON.stringify({ out, results }, null, 2) + '\n');
    console.log('\nSTEP SUMMARY');
    console.log('step\tstatus\tms\tscreenshot');
    for (const row of results) console.log(`${row.step}\t${row.status}\t${row.ms}\t${row.screenshot?.path || ''}`);
    console.log(`WALK_RESULTS ${path.join(out, 'walk-results.json')}`);
    if (results.some(row => row.status === 'FAIL')) process.exitCode = 1;
    const mock = await mockReady.catch(() => null);
    mock?.close();
    quitFixture(server, webappServer, rfbServer);
  }
});
