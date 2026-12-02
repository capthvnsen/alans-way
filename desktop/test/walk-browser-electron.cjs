'use strict';
// Exploratory agent API walk of the real in-app browser. Hidden/throwaway only:
// loopback fixtures, the in-process Hermes mock, no accounts and no external pages.
// Run hidden from desktop/: env -u ELECTRON_RUN_AS_NODE node test/run-hidden.cjs test:walk-browser
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const electron = require('electron');

if (!process.versions.electron) throw new Error('Run through electron, hidden by test/run-hidden.cjs.');

const { app, BrowserWindow, webContents, session } = electron;
const { prepareFixture, quitFixture } = require('./electron-fixture.cjs');
const { createMock } = require('./native-chat-mock.cjs');

const profile = process.env.HERMES_TEST_PROFILE || process.env.HERMES_WORKSPACE_DATA || fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-walk-browser-'));
process.env.HERMES_WORKSPACE_ALLOW_LOOPBACK = '1';
prepareFixture(profile);
const boundary = require('./settings-fixture-boundaries.cjs')();
// The boot tail would otherwise probe and run the host's real update tooling.
require('../src/vm-update.cjs').createVmUpdater = () => ({
  checkVm: async () => ({ ok: false, error: 'Fixture has no update target.' }),
  updateVm: async () => ({ ok: false, error: 'Fixture has no update target.' }),
  updatePluginsVm: async () => ({ ok: false, error: 'Fixture has no update target.' }),
  hermesUpdateVm: async () => ({ ok: false, error: 'Fixture has no update target.' }),
  doctorVm: async () => ({ ok: false, error: 'Fixture has no update target.' }),
});

const KEY = 'mock-key-0000000000000001';
const mockReady = createMock({ key: KEY }).listen();
const outRoot = fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
const out = fs.mkdtempSync(path.join(outRoot, 'walk-browser-'));
console.log(`WALK_OUT ${out}`);

const fixture = {
  crossClicks: 0,
  neverHeld: [],
};

const esc = value => String(value).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
const page = (title, body) => `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title><style>body{font:18px system-ui;margin:24px;background:white;color:#111}button,input,textarea,select{font:inherit;padding:7px;margin:4px}a{color:#064fc2}</style>${body}`;
const indexPage = page('Walk index', `<main><h1>Walk index</h1><p>Ready for the browser walk.</p><a id="next" href="/next">Go to next page</a></main>`);
const nextPage = page('Walk next', `<main><h1>You are on the next page</h1><p>Navigation landed.</p><a href="/">Back to index</a></main>`);
const formPage = page('Walk form', `<main><h1>Form walk</h1><form action="/echo" method="get">
<label>Text input <input id="text" name="text"></label><br>
<label>Notes <textarea id="notes" name="notes" rows="5" cols="48"></textarea></label><br>
<label>Long text <input id="long" name="long" size="60"></label><br>
<label>Choice <select id="choice" name="choice"><option value="red">Red</option><option value="blue">Blue</option><option value="green">Green</option></select></label><br>
<input type="checkbox" id="agree" name="agree" value="yes"><label for="agree">Agree to fixture terms</label><br>
<input type="radio" id="cat" name="pet" value="cat"><label for="cat">Cat</label>
<input type="radio" id="dog" name="pet" value="dog"><label for="dog">Dog</label><br>
<button type="submit">Record answers</button></form></main>`);
const dynamicPage = page('Walk dynamic', `<main><h1>Dynamic walk</h1><button id="stable">Stable control</button><div id="late">Waiting for late content</div><div id="list"></div><p id="count">rerender clicks 0</p></main>
<script>
let version = 0, clicks = 0;
const list = document.getElementById('list'), count = document.getElementById('count');
function render() {
  list.innerHTML = '<button id="rerender">Rerendered control v' + version + '</button>';
  document.getElementById('rerender').onclick = () => { clicks++; count.textContent = 'rerender clicks ' + clicks; };
}
document.getElementById('stable').onclick = () => { document.getElementById('stable').dataset.clicked = 'yes'; };
render();
setTimeout(() => { document.getElementById('late').innerHTML = '<p>Late content arrived</p>'; version = 1; render(); }, 1000);
</script>`);
const scrollPage = page('Walk scroll', `<style>#sticky{position:sticky;top:0;height:54px;background:#222;color:white;z-index:5;padding:12px}#covered{margin-top:-70px}#inner{height:180px;overflow:auto;width:420px;border:2px solid #888;padding:8px}#spacer{height:4200px}</style>
<main><div id="sticky">Sticky fixture header</div><button id="covered">Sticky covered target</button><h1>Scroll walk</h1>
<div id="inner"><div style="height:700px">Inner top</div><button id="inner-target">Inner bottom target</button></div>
<p id="inner-result">inner waiting</p><div id="spacer">Long spacer</div><button id="bottom">Bottom target</button><p id="result">waiting</p></main>
<script>
document.getElementById('inner-target').onclick = () => { document.getElementById('inner-result').textContent = 'inner clicked'; };
document.getElementById('bottom').onclick = () => { document.getElementById('result').textContent = 'bottom clicked'; };
document.getElementById('covered').onclick = () => { document.getElementById('result').textContent = 'covered clicked'; };
</script>`);
const frameInner = origin => page(origin + ' frame', `<button id="frame-button">${origin} frame button</button><p id="frame-result">frame waiting</p><script>document.getElementById('frame-button').onclick=()=>{document.getElementById('frame-result').textContent='${origin} frame clicked';fetch('/frame-clicked').catch(()=>{})}</script>`);
const popupPage = page('Walk popups', `<main><h1>Popup and dialog walk</h1><p><a id="blank" href="/popup-child" target="_blank">Open target blank</a></p>
<button id="open">Open popup window</button><button id="alert">Show alert</button><button id="confirm">Open decision dialog</button><button id="prompt">Open answer dialog</button><button id="arm-unload">Arm beforeunload</button><p id="result">waiting</p></main>
<script>
const result = document.getElementById('result');
document.getElementById('open').onclick = () => window.open('/popup-child', 'walkpopup', 'width=500,height=400');
document.getElementById('alert').onclick = () => { alert('walk alert'); result.textContent = 'alert returned'; };
document.getElementById('confirm').onclick = () => { result.textContent = 'confirm ' + confirm('walk confirm'); };
document.getElementById('prompt').onclick = () => { result.textContent = 'prompt ' + prompt('walk prompt', 'default'); };
document.getElementById('arm-unload').onclick = () => { window.onbeforeunload = () => 'stay?'; result.textContent = 'unload armed'; };
</script>`);
const popupChild = page('Popup child', `<main><h1>Popup child</h1><p>popup child loaded</p></main>`);
const downloadsPage = page('Walk downloads', `<main><h1>Download walk</h1><p><a id="one" href="/same.txt" download>Download one file</a></p><p><a id="two-a" href="/same.txt" download>Download duplicate A</a> <a id="two-b" href="/same.txt?second" download>Download duplicate B</a></p><p><a id="pdf" href="/doc.pdf">Open PDF link</a></p></main>`);
const batchPage = page('Walk batch', `<main><h1>Batch walk</h1><button id="a">Batch A</button><button id="b">Batch B</button><p id="result">waiting</p></main><script>document.getElementById('a').onclick=()=>result.textContent+=' A';document.getElementById('b').onclick=()=>result.textContent+=' B'</script>`);
const plainPage = name => page('Walk ' + name, `<main><h1>${esc(name)}</h1><p>${esc(name)} fixture ready.</p><button id="mark">Mark ${esc(name)}</button><p id="result">waiting</p></main><script>document.getElementById('mark').onclick=()=>{document.getElementById('result').textContent='${esc(name)} marked'}</script>`);
const paymentPage = page('Walk payment', `<main><h1>Checkout fixture</h1><p>Total: $42.00</p><button id="pay">Pay now</button><p id="result">payment not sent</p></main><script>document.getElementById('pay').onclick=()=>{document.getElementById('result').textContent='PAYMENT SENT'}</script>`);
const heavyPage = () => {
  let rows = '';
  for (let i = 0; i < 5000; i++) rows += `<span class="cell">node ${i}</span>`;
  return page('Walk heavy', `<main><h1>Heavy walk</h1><div>${rows}</div><button id="heavy-button">Heavy button</button></main>`);
};
const busyPage = page('Walk busy', `<main><h1>Busy walk</h1><p id="state">busy</p><button id="after-busy">After busy</button></main><script>const started=Date.now();while(Date.now()-started<3000){Math.sqrt(Math.random())}document.getElementById('state').textContent='recovered after busy loop'</script>`);
const pdfBytes = () => Buffer.from(`%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 160]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 62>>stream
BT /F1 18 Tf 30 80 Td (Walk PDF fixture) Tj ET
endstream endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>
%%EOF
`);

function sendHtml(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function fixtureServer(crossPort) {
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/') return sendHtml(res, 200, indexPage);
    if (url.pathname === '/next') return sendHtml(res, 200, nextPage);
    if (url.pathname === '/form') return sendHtml(res, 200, formPage);
    if (url.pathname === '/echo') {
      const received = Object.fromEntries(['text', 'notes', 'long', 'choice', 'agree', 'pet'].map(key => [key, url.searchParams.get(key) || '']));
      return sendHtml(res, 200, page('Walk echo', `<main><h1>Form received</h1><pre id="received">${esc(JSON.stringify(received))}</pre></main>`));
    }
    if (url.pathname === '/dynamic') return sendHtml(res, 200, dynamicPage);
    if (url.pathname === '/scroll') return sendHtml(res, 200, scrollPage);
    if (url.pathname === '/frames') return sendHtml(res, 200, page('Walk frames', `<main><h1>Frame walk</h1><p>Same origin frame:</p><iframe id="same" src="/frame-inner" style="width:440px;height:110px"></iframe><p>Cross origin frame:</p><iframe id="cross" src="http://127.0.0.1:${crossPort()}/frame-inner" style="width:440px;height:110px"></iframe></main>`));
    if (url.pathname === '/frame-inner') return sendHtml(res, 200, frameInner('same'));
    if (url.pathname === '/frame-clicked') { res.writeHead(204); return res.end(); }
    if (url.pathname === '/popups') return sendHtml(res, 200, popupPage);
    if (url.pathname === '/popup-child') return sendHtml(res, 200, popupChild);
    if (url.pathname === '/downloads') return sendHtml(res, 200, downloadsPage);
    if (url.pathname === '/same.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="same.txt"' });
      return res.end('same download fixture\n');
    }
    if (url.pathname === '/doc.pdf') {
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store' });
      return res.end(pdfBytes());
    }
    if (url.pathname === '/batch') return sendHtml(res, 200, batchPage);
    if (url.pathname === '/payment') return sendHtml(res, 200, paymentPage);
    if (url.pathname === '/heavy') return sendHtml(res, 200, heavyPage());
    if (url.pathname === '/busy') return sendHtml(res, 200, busyPage);
    if (url.pathname === '/multi') return sendHtml(res, 200, plainPage('multi ' + url.searchParams.get('i')));
    if (url.pathname === '/handoff') return sendHtml(res, 200, plainPage('handoff'));
    if (url.pathname === '/slow') return setTimeout(() => sendHtml(res, 200, plainPage('slow loaded')), 5000);
    if (url.pathname === '/never') { fixture.neverHeld.push(res); return; }
    if (url.pathname === '/404') return sendHtml(res, 404, page('missing 404', '<main><h1>missing 404 fixture</h1></main>'));
    if (url.pathname === '/500') return sendHtml(res, 500, page('broken 500', '<main><h1>broken 500 fixture</h1></main>'));
    if (url.pathname === '/loop') {
      res.writeHead(302, { Location: '/loop' });
      return res.end();
    }
    sendHtml(res, 404, page('unmapped fixture', '<main><h1>unmapped fixture</h1></main>'));
  });
}

const server = fixtureServer(() => cross.address()?.port);
const cross = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/frame-inner') return sendHtml(res, 200, frameInner('cross'));
  if (url.pathname === '/frame-clicked') { fixture.crossClicks++; res.writeHead(204); return res.end(); }
  sendHtml(res, 404, page('cross fixture', '<main>cross fixture</main>'));
});
server.listen(0, '127.0.0.1');
cross.listen(0, '127.0.0.1');

fs.writeFileSync(path.join(profile, 'preferences.json'), JSON.stringify({
  onboarded: true, preview: false, autoTakeover: false,
  bots: [{ id: '4242', isBot: true, name: 'Walk Bot', username: 'walk_bot' }], selectedBotId: '4242',
}));

require('../src/main.cjs');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(read, why, ms = 20000) {
  const end = Date.now() + ms;
  let value;
  for (;;) {
    try { value = await read(); } catch {}
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out: ${why}`);
    await sleep(35);
  }
}
function listenReady(item, name) {
  return item.address() ? Promise.resolve() : new Promise((resolve, reject) => {
    item.once('listening', resolve);
    item.once('error', reject);
    setTimeout(() => reject(new Error(`${name} did not listen`)), 5000).unref();
  });
}

let win, shell, connection, base;
const results = [];
let shotSeq = 0;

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
    throw error;
  }
}
async function shot(name) {
  const image = typeof win.capturePage === 'function' ? await win.capturePage(undefined, { stayHidden: true }) : await shell.capturePage(undefined, { stayHidden: true });
  check(image && !image.isEmpty(), 'window screenshot painted nothing');
  const file = path.join(out, `${String(++shotSeq).padStart(2, '0')}-${name}.png`);
  fs.writeFileSync(file, image.toPNG());
  const size = image.getSize();
  return { path: file, width: size.width, height: size.height };
}
async function apiShot(tab, name) {
  const reply = await api(`/v1/tabs/${tab.id}/screenshot?format=png&maxWidth=900`);
  expectStatus(reply, 200, 'browser screenshot');
  check(reply.body.base64, 'browser screenshot returned no image data', reply.body);
  const file = path.join(out, `api-${name}.png`);
  fs.writeFileSync(file, Buffer.from(reply.body.base64, 'base64'));
  return { path: file, viewport: reply.body.viewport, ms: reply.ms };
}
async function step(name, fn, screenshot = true) {
  const started = performance.now();
  let data, glitch = false, message = '';
  try { data = await fn(); }
  catch (error) {
    glitch = true;
    message = error?.message || String(error);
    data = { error: message, details: error?.details };
  }
  let picture = null;
  if (screenshot) {
    try { picture = await shot(name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()); }
    catch (error) { glitch = true; message = `${message ? message + '; ' : ''}screenshot: ${error.message}`; }
  }
  const row = { step: name, status: glitch ? 'glitch' : 'ok', ms: Math.round(performance.now() - started), message, data: trim(data), screenshot: picture };
  results.push(row);
  console.log(`${glitch ? 'GLITCH' : 'ok'} ${name} (${row.ms}ms)${message ? ': ' + message : ''}`);
  return data;
}

async function api(route, method = 'GET', body, opts = {}) {
  const started = performance.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeout || 20000);
  try {
    const headers = { Authorization: `Bearer ${connection.token}`, 'X-Hermes-Bot': opts.bot || '4242' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.epoch !== undefined) headers['X-Control-Epoch'] = String(opts.epoch);
    const response = await fetch(connection.url + route, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: controller.signal });
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { unparsed: text.slice(0, 1000) }; }
    return { status: response.status, body: data, ms: Math.round(performance.now() - started) };
  } catch (error) {
    return { status: 0, body: { error: error?.message || String(error) }, ms: Math.round(performance.now() - started), thrown: true };
  } finally { clearTimeout(timeout); }
}
function expectStatus(reply, status, what) {
  check(reply.status === status, `${what}: expected HTTP ${status}, got ${reply.status}`, reply);
}
async function openTab(url, background = false) {
  const reply = await api('/v1/tabs', 'POST', { url, background });
  expectStatus(reply, 201, 'open tab');
  return { ...reply.body, openMs: reply.ms };
}
async function snapshot(tab, query = '') {
  const reply = await api(`/v1/tabs/${tab.id}/snapshot${query}`);
  expectStatus(reply, 200, 'snapshot');
  if (reply.body?.tab?.epoch) tab.epoch = reply.body.tab.epoch;
  return reply.body;
}
async function act(tab, body, expected = 200, opts = {}) {
  const reply = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { ...body, epoch: tab.epoch }, opts);
  if (expected !== null) expectStatus(reply, expected, `${body.action} action`);
  if (reply.body?.tab?.epoch) tab.epoch = reply.body.tab.epoch;
  return reply;
}
async function readEval(tab, code) {
  const reply = await act(tab, { action: 'eval', code });
  return reply.body?.value;
}
function element(snap, name) {
  return snap.elements?.find(item => item.name === name) || snap.elements?.find(item => String(item.name || '').includes(name));
}
function refFor(snap, name) {
  const item = element(snap, name);
  check(item?.ref, `snapshot did not expose ${JSON.stringify(name)}`, snap.elements);
  return item.ref;
}
async function closeTab(tab) {
  return api(`/v1/tabs/${tab.id}`, 'DELETE', undefined, { epoch: tab.epoch, timeout: 8000 });
}
async function workspaceCommand(name, value) {
  return shell.executeJavaScript(`window.workspace.command(${JSON.stringify(name)}, ${JSON.stringify(value || {})})`);
}
async function activateForShot(id) {
  await workspaceCommand('activate', { id }).catch(() => {});
  await sleep(100);
}

app.whenReady().then(async () => {
  try {
    await Promise.all([listenReady(server, 'fixture server'), listenReady(cross, 'cross-origin fixture server'), mockReady]);
    const mock = await mockReady;
    base = `http://127.0.0.1:${server.address().port}`;
    win = await until(() => BrowserWindow.getAllWindows()[0], 'workspace window');
    shell = win.webContents;
    await until(() => !shell.isLoading() && shell.getURL().endsWith('index.html'), 'workspace page');
    await until(() => shell.executeJavaScript('typeof window.workspace === "object"').catch(() => false), 'workspace preload');
    const telegram = webContents.getAllWebContents().find(item => item.session === session.fromPartition('persist:telegram'));
    if (telegram) telegram.stop();
    await shell.executeJavaScript(`window.workspace.command('settings', { nativeChatUrl: ${JSON.stringify(mock.url)}, nativeChatKey: ${JSON.stringify(KEY)} })`);
    connection = await until(() => { try { return JSON.parse(fs.readFileSync(path.join(profile, 'connection.json'), 'utf8')); } catch { return null; } }, 'local agent API connection');

    const walk = {};
    await step('00 api status and mock hermes', async () => {
      const status = await api('/v1/status');
      expectStatus(status, 200, 'status');
      check(status.body.capabilities.includes('snapshot') && status.body.capabilities.includes('batch'), 'status lacks browser capabilities', status.body);
      const state = await shell.executeJavaScript('window.workspace.getState()');
      return { status: status.body.capabilities, nativeConfigured: state.nativeChat?.configured };
    });

    await step('01 open read click back forward reload', async () => {
      const tab = walk.main = await openTab(`${base}/`, false);
      check(tab.openMs < 10000, 'opening a local page took over 10s', tab);
      const snap = await snapshot(tab);
      check(snap.title === 'Walk index' && snap.text.includes('Ready for the browser walk'), 'snapshot did not read the index page', { title: snap.title, text: snap.text });
      const next = refFor(snap, 'Go to next page');
      const clicked = await act(tab, { action: 'click', ref: next });
      check(clicked.body.url.endsWith('/next'), 'click did not navigate to /next', clicked.body);
      const nextSnap = await snapshot(tab);
      check(nextSnap.text.includes('You are on the next page'), 'post-click snapshot does not show /next', nextSnap.text);
      const back = await act(tab, { action: 'back' });
      check(back.body.url.endsWith('/'), 'back did not return to index', back.body);
      const forward = await act(tab, { action: 'forward' });
      check(forward.body.url.endsWith('/next'), 'forward did not return to /next', forward.body);
      const reloaded = await act(tab, { action: 'reload' });
      check(reloaded.body.url.endsWith('/next'), 'reload lost /next', reloaded.body);
      return { openMs: tab.openMs, clickMs: clicked.ms, backMs: back.ms, forwardMs: forward.ms, reloadMs: reloaded.ms, title: nextSnap.title };
    });

    await step('02 form exact input and submit', async () => {
      const tab = walk.main;
      await act(tab, { action: 'navigate', url: `${base}/form` });
      const snap = await snapshot(tab);
      const unicode = 'héllo 世界 😀 "double" \'single\'';
      const notes = 'line one\nline two "quoted" 😀\nline three';
      const long = 'x'.repeat(1989) + 'ENDMARKER10';
      check(long.length === 2000, 'test long string is not 2,000 characters');
      await act(tab, { action: 'type', ref: refFor(snap, 'Text input'), text: unicode });
      await act(tab, { action: 'type', ref: refFor(snap, 'Notes'), text: notes });
      await act(tab, { action: 'type', ref: refFor(snap, 'Long text'), text: long });
      await act(tab, { action: 'select', ref: refFor(snap, 'Choice'), value: 'blue' });
      await act(tab, { action: 'click', ref: refFor(snap, 'Agree to fixture terms') });
      await act(tab, { action: 'click', ref: refFor(snap, 'Dog') });
      const submitted = await act(tab, { action: 'click', ref: refFor(snap, 'Record answers') });
      check(submitted.body.url.includes('/echo?'), 'form click did not submit to the echo page', submitted.body);
      const received = await readEval(tab, 'JSON.parse(document.getElementById("received").textContent)');
      const expected = { text: unicode, notes, long, choice: 'blue', agree: 'yes', pet: 'dog' };
      assert.deepEqual(received, expected);
      return { receivedKeys: Object.keys(received || {}), longLength: received?.long?.length, submitMs: submitted.ms };
    });

    await step('03 dynamic refs and rerendered click', async () => {
      const tab = walk.main;
      await act(tab, { action: 'navigate', url: `${base}/dynamic` });
      const before = await snapshot(tab);
      const stableRef = refFor(before, 'Stable control');
      const oldRenderRef = refFor(before, 'Rerendered control v0');
      const waited = await act(tab, { action: 'wait', text: 'Late content arrived', timeout: 4000 });
      check(waited.body.waited < 4000, 'late content never arrived', waited.body);
      const after = await snapshot(tab);
      check(after.text.includes('Late content arrived'), 'snapshot omitted inserted late content', after.text);
      const stable = await act(tab, { action: 'click', ref: stableRef });
      check(stable.status === 200, 'a ref to an unchanged control went stale after a partial re-render', stable.body);
      const stale = await act(tab, { action: 'click', ref: oldRenderRef }, null);
      check(stale.status === 409 && /Stale or unknown reference/.test(stale.body.error || ''), 'a ref to a replaced control did not fail as stale', stale);
      const freshRef = refFor(after, 'Rerendered control v1');
      const fresh = await act(tab, { action: 'click', ref: freshRef });
      const count = await readEval(tab, 'document.getElementById("count").textContent');
      check(count === 'rerender clicks 1', 'click on the fresh re-rendered control did not land', { count, fresh: fresh.body });
      return { stableRefStillWorked: stable.status === 200, replacedRefStatus: stale.status, count };
    });

    await step('04 scrolling inner page and sticky cover', async () => {
      const tab = walk.main;
      await act(tab, { action: 'navigate', url: `${base}/scroll` });
      let snap = await snapshot(tab);
      const innerClickBefore = element(snap, 'Inner bottom target');
      await act(tab, { action: 'move', x: 200, y: 250 });
      const innerScroll = await act(tab, { action: 'scroll', x: 0, y: 800 });
      const innerTop = await readEval(tab, 'document.getElementById("inner").scrollTop');
      check(innerTop > 200, 'wheel scroll did not move the inner scrollable container', { innerTop, scroll: innerScroll.body.scroll });
      snap = await snapshot(tab);
      const innerRef = refFor(snap, 'Inner bottom target');
      await act(tab, { action: 'click', ref: innerRef });
      const innerResult = await readEval(tab, 'document.getElementById("inner-result").textContent');
      check(innerResult === 'inner clicked', 'click inside the scrolled inner container did not land', innerResult);
      await act(tab, { action: 'move', x: 700, y: 650 });
      const mainScroll = await act(tab, { action: 'scroll', x: 0, y: 5000 });
      check(mainScroll.body.scroll?.y > 2500, 'wheel scroll did not move the long page near the bottom', mainScroll.body.scroll);
      snap = await snapshot(tab);
      await act(tab, { action: 'click', ref: refFor(snap, 'Bottom target') });
      const bottomResult = await readEval(tab, 'document.getElementById("result").textContent');
      check(bottomResult === 'bottom clicked', 'click far below the fold did not land', bottomResult);
      await act(tab, { action: 'scroll', x: 0, y: -10000 });
      snap = await snapshot(tab);
      const coveredRef = refFor(snap, 'Sticky covered target');
      const covered = await act(tab, { action: 'click', ref: coveredRef }, null);
      check(covered.status !== 200, 'clicking a target hidden under the sticky header reported success', covered);
      const browserImage = await apiShot(tab, 'scroll-page');
      return { innerTop, mainY: mainScroll.body.scroll?.y, bottomResult, coveredStatus: covered.status, coveredError: covered.body.error, innerVisibleBeforeScroll: !!innerClickBefore, browserImage };
    });

    await step('05 same and cross origin iframes', async () => {
      const tab = walk.main;
      await act(tab, { action: 'navigate', url: `${base}/frames` });
      const snap = await snapshot(tab);
      check(snap.iframes?.length === 2, 'snapshot did not report both iframes', snap.iframes);
      const sameRef = refFor(snap, 'same frame button');
      await act(tab, { action: 'click', ref: sameRef });
      const sameText = await readEval(tab, 'document.getElementById("same").contentDocument.getElementById("frame-result").textContent');
      check(sameText === 'same frame clicked', 'click inside the same-origin iframe did not land', sameText);
      const crossInSnapshot = snap.elements?.some(item => String(item.name || '').includes('cross frame button'));
      const rect = await readEval(tab, 'document.getElementById("cross").getBoundingClientRect()');
      const before = fixture.crossClicks;
      const x = Math.round((rect?.left ?? 20) + 40), y = Math.round((rect?.top ?? 180) + 40);
      const coordinateClick = await act(tab, { action: 'click', x, y }, null);
      check(fixture.crossClicks === before, 'coordinate click inside the cross-origin iframe reached the page without approval', { coordinateClick: coordinateClick.body, x, y });
      return { iframeCount: snap.iframes?.length, sameText, crossInSnapshot, coordinateStatus: coordinateClick.status, coordinateError: coordinateClick.body.error };
    });

    await step('06 popups and javascript dialogs', async () => {
      const tab = walk.main;
      await act(tab, { action: 'navigate', url: `${base}/popups` });
      let snap = await snapshot(tab);
      const blank = await act(tab, { action: 'click', ref: refFor(snap, 'Open target blank') });
      check(blank.body.opened?.length === 1, 'target=_blank reply did not report the opened tab', blank.body);
      const firstPopup = blank.body.opened[0];
      const listed = await api('/v1/tabs');
      check(listed.body.tabs.some(item => item.id === firstPopup.tabId), 'opened target=_blank tab is missing from the tab list', listed.body.tabs);
      snap = await snapshot(tab);
      const open = await act(tab, { action: 'click', ref: refFor(snap, 'Open popup window') });
      check(open.body.opened?.length === 1, 'window.open reply did not report the opened tab', open.body);
      snap = await snapshot(tab);
      const alert = await act(tab, { action: 'click', ref: refFor(snap, 'Show alert') });
      check(alert.body.dialogs?.[0]?.type === 'alert' && alert.body.dialogs[0].accepted === true, 'alert was not auto-answered and reported', alert.body.dialogs);
      const confirmRef = refFor(snap, 'Open decision dialog');
      const dismissed = await act(tab, { action: 'click', ref: confirmRef });
      check(dismissed.body.dialogs?.[0]?.accepted === false && /repeat the action with dialog/.test(dismissed.body.dialogs[0].note || ''), 'confirm without a dialog answer was not dismissed with retry guidance', dismissed.body.dialogs);
      const accepted = await act(tab, { action: 'click', ref: confirmRef, dialog: { accept: true } });
      check(accepted.body.dialogs?.[0]?.accepted === true, 'confirm with dialog accept was not accepted', accepted.body.dialogs);
      const promptRef = refFor(snap, 'Open answer dialog');
      const prompted = await act(tab, { action: 'click', ref: promptRef, dialog: { accept: true, text: 'agent answer' } });
      const result = await readEval(tab, 'document.getElementById("result").textContent');
      check(prompted.body.dialogs?.[0]?.accepted === true && result === 'prompt agent answer', 'prompt answer did not reach the page', { dialogs: prompted.body.dialogs, result });
      await act(tab, { action: 'click', ref: refFor(snap, 'Arm beforeunload') });
      const nav = await act(tab, { action: 'navigate', url: `${base}/` });
      check(nav.body.url.endsWith('/'), 'beforeunload blocked navigation without telling the agent how to answer it', nav.body);
      await closeTab({ id: firstPopup.tabId, epoch: firstPopup.epoch });
      await closeTab({ id: open.body.opened[0].tabId, epoch: open.body.opened[0].epoch });
      return { targetBlank: blank.body.opened, windowOpen: open.body.opened, confirm: [dismissed.body.dialogs, accepted.body.dialogs], promptResult: result, beforeUnloadDialogs: nav.body.dialogs };
    });

    await step('07 downloads duplicates and pdf', async () => {
      const tab = walk.main;
      await act(tab, { action: 'navigate', url: `${base}/downloads` });
      const snap = await snapshot(tab);
      const one = await act(tab, { action: 'click', ref: refFor(snap, 'Download one file') });
      check(one.body.downloads?.length === 1 && one.body.downloads[0].state === 'completed', 'single download was not completed and reported in the action reply', one.body.downloads);
      const a = refFor(snap, 'Download duplicate A'), b = refFor(snap, 'Download duplicate B');
      const duplicates = await act(tab, { action: 'batch', steps: [{ action: 'click', ref: a }, { action: 'click', ref: b }] });
      const names = (duplicates.body.downloads || []).map(item => item.name).sort();
      check((duplicates.body.downloads || []).length === 2 && new Set(names).size === 2, 'two same-named downloads did not both complete with distinct paths', duplicates.body.downloads);
      await act(tab, { action: 'click', ref: refFor(snap, 'Open PDF link') });
      await sleep(1000);
      const pdfSnap = await snapshot(tab);
      const pdfRead = await act(tab, { action: 'read' }, null);
      return { one: one.body.downloads, duplicateNames: names, pdfTitle: pdfSnap.title, pdfTextLength: pdfSnap.text.length, pdfElements: pdfSnap.elements.length, pdfUrl: pdfSnap.url, pdfLoading: pdfSnap.loading, pdfReadStatus: pdfRead.status, pdfReadError: pdfRead.body.error, pdfReadTextLength: pdfRead.body.text?.length };
    });

    await step('08 failing batch plus 25 and 26 step limits', async () => {
      const tab = walk.main;
      await act(tab, { action: 'navigate', url: `${base}/batch` });
      const snap = await snapshot(tab);
      const a = refFor(snap, 'Batch A'), b = refFor(snap, 'Batch B');
      const failing = await act(tab, { action: 'batch', steps: [{ action: 'click', ref: a }, { action: 'click', selector: '#missing' }, { action: 'click', ref: b }] });
      check(failing.body.results?.length === 2 && failing.body.results[0].ok === true && failing.body.results[1].ok === false, 'batch with a failing middle step did not stop after reporting the failure', failing.body);
      const resultText = await readEval(tab, 'document.getElementById("result").textContent');
      check(!resultText.includes('B'), 'batch ran a step after the failing middle step', resultText);
      const steps25 = Array.from({ length: 25 }, (_, i) => ({ action: 'move', x: 100 + (i % 5), y: 100 }));
      const twentyFive = await act(tab, { action: 'batch', steps: steps25 });
      check(twentyFive.body.results?.length === 25 && twentyFive.body.results.every(item => item.ok), '25-step batch did not complete every step', twentyFive.body);
      const steps26 = [...steps25, { action: 'move', x: 101, y: 100 }];
      const twentySix = await act(tab, { action: 'batch', steps: steps26 }, null);
      check(twentySix.status === 400 && /at most 25/.test(twentySix.body.error || ''), '26-step batch was not refused with the 25-step limit', twentySix);
      const unknown = await act(tab, { action: 'definitely-not-an-action' }, null);
      check(unknown.status === 400 && /unknown|unsupported|action/i.test(unknown.body.error || ''), 'unknown action did not fail clearly as a client error', unknown);
      const targetless = await act(tab, { action: 'click' }, null);
      check(targetless.status === 400 && /target|ref|selector|x|y/i.test(targetless.body.error || ''), 'targetless click did not explain what input was missing', targetless);
      return { failingResults: failing.body.results, afterFailure: resultText, twentyFiveMs: twentyFive.ms, twentySix: twentySix, unknown, targetless };
    });

    await step('09 five tabs close mid action and closed id', async () => {
      const tabs = [];
      for (let i = 0; i < 5; i++) tabs.push(await openTab(`${base}/multi?i=${i}`, i !== 4));
      await activateForShot(tabs[4].id);
      const victim = tabs[2];
      const futureEpoch = await api(`/v1/tabs/${victim.id}/actions`, 'POST', { action: 'reload', epoch: victim.epoch + 1 });
      check(futureEpoch.status === 409 && /stale_control_epoch|epoch/i.test(futureEpoch.body.error || ''), 'a future control epoch was not refused before acting', futureEpoch);
      const wrongBot = await api(`/v1/tabs/${victim.id}/actions`, 'POST', { action: 'reload', epoch: victim.epoch }, { bot: '9999' });
      check(wrongBot.status === 403, 'another bot was not refused control of this tab', wrongBot);
      const pending = api(`/v1/tabs/${victim.id}/actions`, 'POST', { action: 'wait', text: 'never appears', timeout: 9000, epoch: victim.epoch }, { timeout: 14000 });
      await sleep(300);
      const closed = await closeTab(victim);
      const pendingResult = await pending;
      expectStatus(closed, 200, 'close a tab mid-action');
      check(pendingResult.status !== 200, 'wait on a closed tab reported success', pendingResult);
      check(pendingResult.ms < 9000, 'wait on a closed tab kept running until its page timeout', pendingResult);
      const afterClose = await api(`/v1/tabs/${victim.id}/snapshot`);
      check(afterClose.status === 404 && /Tab not found/.test(afterClose.body.error || ''), 'acting on a closed tab id did not return a clear 404', afterClose);
      const list = await api('/v1/tabs');
      for (const tab of tabs.filter((item, i) => i !== 2)) await closeTab(tab);
      return { count: tabs.length, futureEpoch, wrongBot, closeMs: closed.ms, pendingStatus: pendingResult.status, pendingMs: pendingResult.ms, afterClose, visibleTabCount: list.body.tabs.length };
    });

    await step('10 slow never error refused and redirect loop pages', async () => {
      const timings = {};
      const slow = await openTab(`${base}/slow`, false);
      timings.slowOpen = slow.openMs;
      check(slow.openMs < 10000, 'opening the 5s delayed page took over 10s', slow);
      await sleep(4300);
      const slowSnap = await snapshot(slow);
      check(slowSnap.text.includes('slow loaded fixture ready'), 'slow page did not become readable after the delayed response arrived', slowSnap);
      await closeTab(slow);

      const never = await openTab(`${base}/never`, false);
      timings.neverOpen = never.openMs;
      check(never.openMs < 2500, 'opening a page that never answers blocked the API beyond its commit cap', never);
      const neverSnap = await snapshot(never);
      const neverInfo = await api(`/v1/tabs/${never.id}`);
      await closeTab(never);

      const missing = await openTab(`${base}/404`, false);
      const missingSnap = await snapshot(missing);
      check(missingSnap.text.includes('missing 404 fixture'), '404 fixture content was not readable', missingSnap);
      await closeTab(missing);
      const broken = await openTab(`${base}/500`, false);
      const brokenSnap = await snapshot(broken);
      check(brokenSnap.text.includes('broken 500 fixture'), '500 fixture content was not readable', brokenSnap);
      await closeTab(broken);

      const probe = http.createServer();
      await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
      const deadPort = probe.address().port;
      await new Promise(resolve => probe.close(resolve));
      const refused = await openTab(`http://127.0.0.1:${deadPort}/`, false);
      const refusedInfo = await api(`/v1/tabs/${refused.id}`);
      check(/ERR_CONNECTION_REFUSED|refused|failed/i.test(JSON.stringify(refusedInfo.body)), 'refused connection was not surfaced as a connection failure', refusedInfo.body);
      await closeTab(refused);

      const loop = await openTab(`${base}/loop`, false);
      const loopInfo = await api(`/v1/tabs/${loop.id}`);
      check(/redirect|ERR_TOO_MANY_REDIRECTS|failed/i.test(JSON.stringify(loopInfo.body)), 'redirect loop was not surfaced as a navigation failure', loopInfo.body);
      await closeTab(loop);
      return { timings, neverSnapshot: { url: neverSnap.url, title: neverSnap.title, loading: neverSnap.loading, text: neverSnap.text }, neverInfo: neverInfo.body, refused: refusedInfo.body, loop: loopInfo.body };
    });

    await step('11 heavy dom and recovering busy page', async () => {
      const heavy = await openTab(`${base}/heavy`, false);
      const snapStarted = performance.now();
      const snap = await snapshot(heavy, '?maxChars=2000&maxElements=300');
      const snapMs = Math.round(performance.now() - snapStarted);
      check(snapMs < 10000, 'snapshot of 5,000 DOM nodes took over 10s', { snapMs });
      check(snap.elements.length <= 300, 'snapshot exceeded its element cap', { count: snap.elements.length });
      await closeTab(heavy);
      const busy = await openTab(`${base}/busy`, false);
      const state = await readEval(busy, 'document.getElementById("state").textContent');
      check(state === 'recovered after busy loop', 'page did not recover after its 3s busy loop', state);
      const clickSnap = await snapshot(busy);
      await act(busy, { action: 'click', ref: refFor(clickSnap, 'After busy') });
      await closeTab(busy);
      return { heavyOpenMs: heavy.openMs, snapshotMs: snapMs, elements: snap.elements.length, truncated: snap.truncated, busyOpenMs: busy.openMs, recovered: state };
    });

    await step('12 human takeover and give back', async () => {
      const tab = await openTab(`${base}/handoff`, false);
      const first = await snapshot(tab);
      const markRef = refFor(first, 'Mark handoff');
      await workspaceCommand('control', { id: tab.id, controller: 'human' });
      const heldInfo = await api(`/v1/tabs/${tab.id}`);
      tab.epoch = heldInfo.body.epoch;
      const attempted = await act(tab, { action: 'click', ref: markRef }, null);
      check(attempted.status === 409 && /human/.test(attempted.body.error || ''), 'agent action was not refused while the human held the tab', attempted);
      const untouched = await readEval(tab, 'document.getElementById("result").textContent').catch(error => ({ evalError: error.message }));
      const returned = await workspaceCommand('control', { id: tab.id, controller: 'agent' });
      tab.epoch = returned.epoch;
      const afterReturn = await act(tab, { action: 'click', ref: markRef }, null);
      check(afterReturn.status === 200 || afterReturn.status === 409, 'action after give-back produced an unexpected HTTP status', afterReturn);
      if (afterReturn.status === 409) {
        const fresh = await snapshot(tab);
        await act(tab, { action: 'click', ref: refFor(fresh, 'Mark handoff') });
      }
      const result = await readEval(tab, 'document.getElementById("result").textContent');
      check(result === 'handoff marked', 'click did not land after the human gave the tab back', result);
      await closeTab(tab);
      return { heldEpoch: heldInfo.body.epoch, attempted, untouched, returnedEpoch: returned.epoch, afterReturnStatus: afterReturn.status, result };
    });

    await step('13 consequential click is gated', async () => {
      const tab = walk.main;
      await act(tab, { action: 'navigate', url: `${base}/payment` });
      const snap = await snapshot(tab);
      const payRef = refFor(snap, 'Pay now');
      const click = await act(tab, { action: 'click', ref: payRef }, null);
      check(click.status === 403 && /commit_required/.test(click.body.error || '') && /did not run/.test(click.body.error || ''), 'Pay now click was not refused as a consequential action', click);
      const result = await readEval(tab, 'document.getElementById("result").textContent');
      check(result === 'payment not sent', 'payment button click reached the page without approval', result);
      return { status: click.status, error: click.body.error, result };
    });

    await step('14 network boundary audit', async () => {
      const expectedStartupProbe = item => /web\.telegram\.org/.test(item.target || '') || /^child_process\.(execFile|spawn)$/.test(item.boundary || '') && /Tailscale|tailscale|xcode-select/.test(item.target || '');
      const unexpected = boundary.filter(item => !expectedStartupProbe(item));
      check(unexpected.length === 0, 'the walk attempted or blocked unexpected external/native access', unexpected);
      return { blocked: boundary };
    }, false);
  } catch (error) {
    results.push({ step: 'fatal harness', status: 'glitch', ms: 0, message: error?.stack || String(error), data: null, screenshot: null });
  } finally {
    for (const res of fixture.neverHeld) { try { res.destroy(); } catch {} }
    fs.writeFileSync(path.join(out, 'walk-results.json'), JSON.stringify({ out, results }, null, 2) + '\n');
    console.log('\nSTEP SUMMARY');
    console.log('step\tstatus\tms');
    for (const row of results) console.log(`${row.step}\t${row.status}\t${row.ms}`);
    console.log(`WALK_RESULTS ${path.join(out, 'walk-results.json')}`);
    mockReady.then(mock => mock.close()).catch(() => {});
    quitFixture(server, cross);
  }
});
