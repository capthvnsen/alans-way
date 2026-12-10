const { ip: fixtureTailnet } = require('./tailnet-fixture.cjs');
// Runs the real scripts/vps-browser-host.cjs broker against a stub CDP socket.
// No Chromium launches; the fixture answers just enough DevTools protocol to
// exercise the overseer role and the human-controlled read gate end to end.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { spawn } = require('node:child_process');
const { HANDBACK_MS, redactTabForBot } = require('../src/core.cjs');
const { screenshotClip } = require('../src/cdp.cjs');
const { createMirrorPusher, toCdpCookie, toElectronCookies } = require('../src/vps-browser.cjs');
const { continuedOnVm, requireAgentClaim } = require('../src/core.cjs');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
function wsAccept(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}
function wsFrame(data) {
  const payload = Buffer.from(data);
  let header;
  if (payload.length < 126) header = Buffer.from([0x81, payload.length]);
  else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81; header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81; header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, payload]);
}
function wsParse(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const opcode = buffer[offset] & 0x0f,
      masked = buffer[offset + 1] & 0x80;
    let length = buffer[offset + 1] & 0x7f,
      cursor = offset + 2;
    if (length === 126) {
      if (cursor + 2 > buffer.length) break;
      length = buffer.readUInt16BE(cursor); cursor += 2;
    } else if (length === 127) {
      if (cursor + 8 > buffer.length) break;
      length = Number(buffer.readBigUInt64BE(cursor)); cursor += 8;
    }
    let mask;
    if (masked) {
      if (cursor + 4 > buffer.length) break;
      mask = buffer.subarray(cursor, cursor + 4); cursor += 4;
    }
    if (cursor + length > buffer.length) break;
    let payload = buffer.subarray(cursor, cursor + length);
    if (mask) {
      const clear = Buffer.alloc(length);
      for (let i = 0; i < length; i++) clear[i] = payload[i] ^ mask[i % 4];
      payload = clear;
    }
    frames.push({ opcode, payload });
    offset = cursor + length;
  }
  return { frames, rest: buffer.subarray(offset) };
}
function stubEvaluate(pages, sessionId, expression, viewport) {
  const page = pages.get(sessionId) || { url: 'about:blank', title: 'Stub page' };
  // Like a page, a document numbers its control after the tab's seed and keeps that ref.
  const seed = Number((/"seed":(\d+)/.exec(expression) || [])[1] || 0);
  if (expression.includes('hw.snapshotReader')) {
    if (page.failReads) return { __error: 'Execution context was destroyed.' };
    if (!expression.includes('items.push') && !page.reader) return { readerMissing: true };
    page.reader = true;
    page.ref ||= `e${seed + 1}`;
    return { title: page.title, url: page.url, text: page.text ?? 'stub page text',
      elements: [{ ref: page.ref, role: 'button', name: 'Stub button', type: '', value: '', href: '', disabled: false }], seq: Number(page.ref.slice(1)),
      viewport: { width: 900, height: 700, deviceScaleFactor: 1 }, iframes: [] };
  }
  if (expression.includes('document.readyState')) {
    if (String(page.url).includes('slow.example')) return { url: page.url, title: page.title, ready: 'loading' };
    return { url: page.url, title: page.title, ready: 'complete' };
  }
  if (expression.includes('drafts.push')) return { url: page.url, title: page.title, scroll: { x: 0, y: 0 }, drafts: [] };
  if (expression.includes('c.drafts')) {
    const c = JSON.parse(/const c = (.*);\n/.exec(expression)[1]);
    return { verification: expression.includes('needs-review.example') || page.url !== c.url ? 'review_required' : 'ready', restored: 0, skipped: 0 };
  }
  if (expression.includes('link[rel~=icon]')) return '';
  if (expression.includes('innerWidth')) return viewport;
  return null;
}
function createStubCdp() {
  const pages = new Map();
  let created = 0, active;
  const dispatch = (message) => {
    const { method, params = {}, sessionId } = message;
    const page = pages.get(sessionId);
    server.calls.push({ method, params, sessionId });
    switch (method) {
      case 'Target.getTargets': return { targetInfos: server.targets };
      case 'Target.createTarget': return { targetId: `stub-target-${++created}` };
      case 'Target.attachToTarget': {
        const id = `stub-session-${params.targetId}`;
        const known = server.targets.find((t) => t.targetId === params.targetId);
        pages.set(id, { url: known?.url || 'about:blank', title: known?.title || 'Stub page' });
        return { sessionId: id };
      }
      case 'Page.navigate':
        if (String(params.url).includes('fail.example')) return { __error: 'net::ERR_FAILED' };
        if (page) { page.url = String(params.url).includes('redirect.example') ? 'https://login.example/' : params.url; page.ref = undefined; page.reader = false; }
        return {};
      case 'Network.setCookies':
        return params.cookies.some((c) => c.name === 'bad') ? { __error: 'Invalid cookie fields' } : {};
      case 'Network.getCookies': return { cookies: server.cookies };
      case 'Page.captureScreenshot': return { data: PNG };
      case 'Page.getNavigationHistory': return { currentIndex: 0, entries: [] };
      case 'Runtime.evaluate': {
        const value = stubEvaluate(pages, sessionId, params.expression, server.viewport);
        return value?.__error ? { __error: value.__error } : { result: { value } };
      }
      default: return {};
    }
  };
  const server = http.createServer((req, res) => {
    if (req.url === '/json/version')
      return res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/browser/stub` }));
    res.writeHead(404);
    res.end();
  });
  server.calls = [];
  server.cookies = [];
  server.pages = pages;
  server.pause = (matches) => {
    let entered, release;
    const gate = { matches, entered: new Promise(resolve => { entered = resolve; }), released: new Promise(resolve => { release = resolve; }), release };
    gate.start = entered;
    server.gate = gate;
    return gate;
  };
  server.viewport = { width: 900, height: 700, deviceScaleFactor: 1, pageLeft: 0, pageTop: 0 };
  server.targets = [];
  server.send = (method, params, sessionId) => active.write(wsFrame(JSON.stringify({ method, params, sessionId })));
  server.on('upgrade', (req, socket) => {
    active = socket;
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${wsAccept(req.headers['sec-websocket-key'])}\r\n\r\n`,
    );
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const { frames, rest } = wsParse(buffer);
      buffer = rest;
      for (const frame of frames) {
        if (frame.opcode === 8) { socket.end(); return; }
        if (frame.opcode === 9) continue;
        if (frame.opcode !== 1) continue;
        const message = JSON.parse(frame.payload.toString());
        if (message.id) {
          const reply = dispatch(message);
          const gate = server.gate?.matches(message) ? server.gate : null;
          if (gate) { server.gate = null; gate.start(); }
          Promise.resolve(gate?.released).then(() => socket.write(wsFrame(JSON.stringify(reply?.__error ? { id: message.id, error: { message: reply.__error } } : { id: message.id, result: reply }))));
        }
        if (message.method === 'Page.reload')
          setTimeout(() => socket.write(wsFrame(JSON.stringify({ method: 'Page.loadEventFired', sessionId: message.sessionId, params: {} }))), 300);
      }
    });
  });
  return server;
}

const hosts = [];
async function startHost({ env = {}, config = {}, tabs, targets, mirror, now, auditActions = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-vps-host-'));
  const stub = createStubCdp();
  if (targets) stub.targets = targets;
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ cdpUrl: `http://127.0.0.1:${stub.address().port}`, port, ...config }));
  if (tabs) fs.writeFileSync(path.join(dir, 'tabs.json'), JSON.stringify(tabs));
  if (mirror) fs.writeFileSync(path.join(dir, 'mirror.json'), JSON.stringify({ bots: mirror }));
  const clockFile = path.join(dir, 'clock');
  const clockScript = path.join(dir, 'clock.cjs');
  if (now !== undefined) {
    fs.writeFileSync(clockFile, String(now));
    fs.writeFileSync(clockScript, `Date.now = () => Number(require('node:fs').readFileSync(${JSON.stringify(clockFile)}, 'utf8'));`);
  }
  const auditFile = path.join(dir, 'actions.jsonl'), auditScript = path.join(dir, 'audit.cjs');
  // Observe the server's response after the client socket is gone.
  if (auditActions) fs.writeFileSync(auditScript, `
    const http = require('node:http'), fs = require('node:fs');
    const emit = http.Server.prototype.emit;
    http.Server.prototype.emit = function(event, ...args) {
      if (event === 'request' && args[0].url.endsWith('/actions')) {
        const [req, res] = args, end = res.end;
        const log = row => fs.appendFileSync(${JSON.stringify(auditFile)}, JSON.stringify(row) + '\\n');
        req.on('end', () => log({ event: 'received' }));
        res.on('close', () => log({ event: 'closed' }));
        res.end = function(body, ...rest) {
          log({ event: 'response', status: res.statusCode, body: JSON.parse(body) });
          return end.call(this, body, ...rest);
        };
      }
      return emit.call(this, event, ...args);
    };
  `);
  const child = spawn(process.execPath, ['--require', path.join(__dirname, 'fake-computer-service.cjs'), ...(now !== undefined ? ['--require', clockScript] : []), ...(auditActions ? ['--require', auditScript] : []), path.join(__dirname, '../scripts/vps-browser-host.cjs'), 'serve'], {
    env: { ...process.env, HERMES_VPS_BROWSER_DATA: dir, ...env },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const host = { dir, stub, child, stderr: '', setNow: value => fs.writeFileSync(clockFile, String(value)),
    actions: () => fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8').trim().split('\n').map(JSON.parse) : [] };
  child.stderr.on('data', (chunk) => { host.stderr += chunk; });
  hosts.push(host);
  const connectionFile = path.join(dir, 'connection.json');
  for (const deadline = Date.now() + 60000; !fs.existsSync(connectionFile);) {
    assert.equal(child.exitCode, null, `VPS host exited early: ${host.stderr}`);
    assert.ok(Date.now() < deadline, `VPS host never wrote connection.json: ${host.stderr}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  host.connection = JSON.parse(fs.readFileSync(connectionFile));
  host.appToken = JSON.parse(fs.readFileSync(path.join(dir, 'app-token.json'))).token;
  host.api = (route, method = 'GET', body, { bot = 'bot-a', human = false, epoch, token } = {}) =>
    fetch(host.connection.url + route, {
      method,
      headers: {
        Authorization: `Bearer ${token ?? (human ? host.appToken : host.connection.token)}`,
        'X-Hermes-Bot': bot,
        'X-Hermes-Human': human ? '1' : '0',
        'X-Control-Epoch': String(epoch ?? ''),
        'Content-Type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }).then(async (response) => ({ status: response.status, data: await response.json() }));
  return host;
}

let main, api;
before(async () => {
  main = await startHost({ env: { HERMES_OVERSEER_BOT_IDS: 'overseer-1, overseer-2' } });
  api = main.api;
});
after(() => {
  for (const host of hosts) { host.child.kill(); host.stub.close(); }
});

test('an overseer lists every tab while regular bots see only their own', async () => {
  const a = (await api('/v1/tabs', 'POST', { url: 'http://alpha.example/' })).data;
  const b = (await api('/v1/tabs', 'POST', { url: 'http://beta.example/' }, { bot: 'bot-b' })).data;
  const aList = (await api('/v1/tabs')).data.tabs.map((t) => t.id);
  const bList = (await api('/v1/tabs', 'GET', undefined, { bot: 'bot-b' })).data.tabs.map((t) => t.id);
  const overseerList = (await api('/v1/tabs', 'GET', undefined, { bot: 'overseer-1' })).data.tabs.map((t) => t.id);
  assert.ok(aList.includes(a.id) && !aList.includes(b.id), 'bot-a sees only its tabs');
  assert.ok(bList.includes(b.id) && !bList.includes(a.id), 'bot-b sees only its tabs');
  assert.ok(overseerList.includes(a.id) && overseerList.includes(b.id), 'overseer sees every tab');
});

test('a continued page returns its tab without waiting for a slow load', async () => {
  const started = Date.now();
  const opened = await api('/v1/tabs', 'POST', { url: 'https://slow.example/doc', settle: false });
  assert.equal(opened.status, 201);
  assert.ok(Date.now() - started < 4000, 'settle:false must not wait out the load');
  assert.equal(opened.data.url, 'https://slow.example/doc');
});

test('bots cannot read a human-controlled tab until control is taken', async () => {
  const held = (await api('/v1/tabs', 'POST', { url: 'http://review.example/' }, { human: true })).data;
  assert.equal(held.controller, 'human');
  assert.equal((await api(`/v1/tabs/${held.id}/snapshot`, 'GET', undefined, { bot: 'bot-b' })).status, 403);
  for (const bot of ['bot-a', 'overseer-1']) {
    for (const read of ['snapshot', 'screenshot']) {
      const blocked = await api(`/v1/tabs/${held.id}/${read}`, 'GET', undefined, { bot });
      assert.equal(blocked.status, 409, `${bot} ${read} on a human tab`);
      assert.equal(blocked.data.error, 'Tab is under human control. Claim it to take it back, then read.');
    }
  }
  const meta = await api(`/v1/tabs/${held.id}`, 'GET', undefined, { bot: 'overseer-1' });
  assert.equal(meta.status, 200);
  assert.equal(meta.data.controller, 'human', 'metadata still reports who holds the tab');
  assert.equal((await api(`/v1/tabs/${held.id}/snapshot`, 'GET', undefined, { human: true })).status, 200);
  const checkpoint = await api(`/v1/tabs/${held.id}/checkpoint`, 'POST', { includeDrafts: true }, { human: true });
  assert.equal(checkpoint.status, 200);
  assert.equal(checkpoint.data.url, 'http://review.example/');
  const seized = await api(`/v1/tabs/${held.id}/control`, 'POST', { controller: 'agent' }, { bot: 'overseer-1' });
  assert.equal(seized.status, 200);
  assert.equal(seized.data.controller, 'agent');
  assert.equal((await api(`/v1/tabs/${held.id}/snapshot`, 'GET', undefined, { bot: 'overseer-1' })).status, 200);
});

test('human-held VPS metadata is redacted for bots in list, get and release replies', async () => {
  const url = 'https://privacy.example/private/document?access=synthetic#fragment';
  const opened = (await api('/v1/tabs', 'POST', { url })).data;
  const released = await api(`/v1/tabs/${opened.id}/control`, 'POST', { controller: 'human' });
  const held = await api(`/v1/tabs/${opened.id}`, 'GET', undefined, { human: true });
  assert.equal(held.data.url, url, 'the app retains the full URL');
  assert.notEqual(held.data.title, '');
  assert.equal((await api(`/v1/tabs/${opened.id}`)).data.id, opened.id);
  const replies = [released.data];
  for (const bot of ['bot-a', 'overseer-1']) {
    replies.push((await api(`/v1/tabs/${opened.id}`, 'GET', undefined, { bot })).data);
    replies.push((await api('/v1/tabs', 'GET', undefined, { bot })).data.tabs.find(tab => tab.id === opened.id));
  }
  for (const tab of replies) {
    assert.equal(tab.controller, 'human');
    assert.equal(tab.url, 'https://privacy.example');
    assert.equal(tab.title, '');
    assert.equal(tab.favicon, '');
  }
  const claimed = await api(`/v1/tabs/${opened.id}/control`, 'POST', { controller: 'agent' });
  assert.equal(claimed.data.url, url, 'agent-held metadata stays complete');
});

test('snapshot bounds, since-dedupe and screenshot format params round-trip', async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: 'http://bounds.example/' })).data;
  const first = await api(`/v1/tabs/${tab.id}/snapshot?maxChars=100&maxElements=10`);
  assert.equal(first.status, 200);
  assert.equal(first.data.text, 'stub page text');
  assert.ok(Number.isInteger(first.data.generation), 'snapshot reports its generation');
  const repeat = await api(`/v1/tabs/${tab.id}/snapshot?since=${first.data.generation}`);
  assert.equal(repeat.status, 200);
  assert.equal(repeat.data.unchanged, true, 'identical content with the last generation dedupes');
  assert.ok(repeat.data.generation > first.data.generation, 'dedupe still advances generation');
  assert.equal(repeat.data.text, undefined, 'an unchanged snapshot carries no payload');
  const chained = await api(`/v1/tabs/${tab.id}/snapshot?since=${repeat.data.generation}`);
  assert.equal(chained.data.unchanged, true, 'dedupe chains across consecutive generations');
  const nav = await api(`/v1/tabs/${tab.id}/actions`, 'POST',
    { action: 'navigate', url: 'http://bounds.example/moved', epoch: tab.epoch });
  assert.equal(nav.status, 200);
  const moved = await api(`/v1/tabs/${tab.id}/snapshot?since=${chained.data.generation}`);
  assert.notEqual(moved.data.unchanged, true, 'a url change breaks the hash and returns a full snapshot');
  assert.equal(moved.data.url, 'http://bounds.example/moved');
  const jpeg = await api(`/v1/tabs/${tab.id}/screenshot?format=jpeg&quality=50&maxWidth=400`);
  assert.equal(jpeg.status, 200);
  assert.equal(jpeg.data.mimeType, 'image/jpeg');
  assert.equal((await api(`/v1/tabs/${tab.id}/screenshot?format=png`)).data.mimeType, 'image/png');
  assert.equal((await api(`/v1/tabs/${tab.id}/screenshot?format=tiff`)).status, 400, 'unknown formats are rejected');
  assert.equal((await api(`/v1/tabs/${tab.id}/snapshot?maxChars=abc`)).status, 400, 'non-integer bounds are rejected');
});

test('screenshot clip follows the scrolled visual viewport', async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: 'http://viewport.example/' })).data;
  try {
    for (const viewport of [
      { width: 900, height: 700, deviceScaleFactor: 1, pageLeft: 0, pageTop: 2400 },
      { width: 900, height: 700, deviceScaleFactor: 1, pageLeft: 0, pageTop: 0 },
      { width: 450, height: 350, deviceScaleFactor: 1, pageLeft: 125, pageTop: 2425 },
    ]) {
      main.stub.viewport = viewport;
      assert.equal((await api(`/v1/tabs/${tab.id}/screenshot?format=png`)).status, 200);
      const { clip } = main.stub.calls.findLast((c) => c.method === 'Page.captureScreenshot').params;
      assert.deepEqual(clip, { x: viewport.pageLeft, y: viewport.pageTop, width: viewport.width, height: viewport.height, scale: 1 });
      const expression = main.stub.calls.findLast((c) => c.method === 'Runtime.evaluate' && c.params.expression.includes('innerWidth')).params.expression;
      const page = { visualViewport: viewport, innerWidth: 900, innerHeight: 700, scrollX: 10, scrollY: 2400, devicePixelRatio: 1 };
      assert.deepEqual({ ...vm.runInNewContext(expression, page) }, viewport);
      assert.deepEqual({ ...vm.runInNewContext(expression, { ...page, visualViewport: undefined }) }, { width: 900, height: 700, deviceScaleFactor: 1, pageLeft: 10, pageTop: 2400 });
    }
  } finally {
    main.stub.viewport = { width: 900, height: 700, deviceScaleFactor: 1, pageLeft: 0, pageTop: 0 };
  }
});

test('desktop screenshot fallback uses the visual viewport and supports pages without it', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/main.cjs'), 'utf8');
  const captureSource = source.slice(source.indexOf('async function captureTab('), source.indexOf('const EMPTY_EFFECT'));
  for (const visualViewport of [
    { width: 900, height: 700, pageLeft: 0, pageTop: 0 },
    { width: 450, height: 350, pageLeft: 125, pageTop: 2425 },
    undefined,
  ]) {
    const page = { innerWidth: 900, innerHeight: 700, scrollX: 10, scrollY: 2400, devicePixelRatio: 1, visualViewport };
    let clip;
    const capture = vm.runInNewContext(`${captureSource}; captureTab`, {
      backgroundCaptureQueue: Promise.resolve(), win: 'visible-host', screenshotClip,
      queueWithDeadline: require('../src/shell-support.cjs').queueWithDeadline, withTimeout: require('../src/agent-input.cjs').withTimeout, CAPTURE_MS: 20000,
      boundedJs: async (_wc, code) => vm.runInNewContext(code, page),
      browserCommand: async (_tab, method, params) => { assert.equal(method, 'Page.captureScreenshot'); clip = params.clip; return { data: PNG }; },
    });
    await capture({ host: 'visible-host', view: { webContents: { capturePage: async () => null } } });
    const expected = visualViewport || { width: 900, height: 700, pageLeft: 10, pageTop: 2400 };
    assert.deepEqual({ ...clip }, { x: expected.pageLeft, y: expected.pageTop, width: expected.width, height: expected.height, scale: 1 });
  }
});

test('an overseer releases and retakes another bot tab; a stranger cannot', async () => {
  const runaway = (await api('/v1/tabs', 'POST', { url: 'http://runaway.example/' }, { bot: 'bot-a' })).data;
  assert.equal(runaway.controller, 'agent');
  assert.equal((await api(`/v1/tabs/${runaway.id}/control`, 'POST', { controller: 'human' }, { bot: 'bot-b' })).status, 403);
  const released = await api(`/v1/tabs/${runaway.id}/control`, 'POST', { controller: 'human' }, { bot: 'overseer-2' });
  assert.equal(released.status, 200);
  assert.equal(released.data.controller, 'human');
  assert.equal((await api(`/v1/tabs/${runaway.id}/snapshot`, 'GET', undefined, { bot: 'bot-a' })).status, 409,
    'the read gate binds the owner too once the tab is human-controlled');
  assert.equal((await api(`/v1/tabs/${runaway.id}/checkpoint`, 'POST', {}, { human: true })).status, 200,
    'human checkpoint still works on a human-controlled tab');
  const retaken = await api(`/v1/tabs/${runaway.id}/control`, 'POST', { controller: 'agent' }, { bot: 'overseer-2' });
  const nav = await api(`/v1/tabs/${runaway.id}/actions`, 'POST',
    { action: 'navigate', url: 'http://halt.example/', epoch: retaken.data.epoch }, { bot: 'overseer-2' });
  assert.equal(nav.status, 200, 'overseer may act on the tab it controls');
  assert.equal((await api(`/v1/tabs/${runaway.id}/checkpoint`, 'POST', {}, { human: true })).status, 409,
    'checkpoint still requires human control');
  const foreign = await api(`/v1/tabs/${runaway.id}/actions`, 'POST',
    { action: 'reload', epoch: retaken.data.epoch + 1 }, { bot: 'bot-b' });
  assert.equal(foreign.status, 403, 'a stranger bot still cannot act');
});

test('reload answers only after the page load event arrives', async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: 'http://reload.example/' })).data;
  const started = Date.now();
  const reload = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'reload', epoch: tab.epoch });
  assert.equal(reload.status, 200);
  assert.ok(Date.now() - started >= 280, 'the action waited for Page.loadEventFired');
});

test('handed-off tabs refuse agent claims until the human gives them over', async () => {
  const source = (await api('/v1/tabs', 'POST', { url: 'http://source.example/' }, { human: true })).data;
  const retired = await api(`/v1/tabs/${source.id}/control`, 'POST',
    { controller: 'human', handoff: { id: 'h1', phase: 'handed_off', destinationHost: 'mac', destinationTabId: 'mac-tab' } }, { human: true });
  assert.equal(retired.data.handoff.phase, 'handed_off');
  const blocked = await api(`/v1/tabs/${source.id}/control`, 'POST', { controller: 'agent' });
  assert.equal(blocked.status, 409);
  assert.match(blocked.data.error, /handoff_source.*mac tab mac-tab/);
  assert.equal((await api(`/v1/tabs/${source.id}/control`, 'POST', { controller: 'agent' }, { bot: 'overseer-1' })).status, 409,
    'an overseer cannot reopen a handed-off source either');
  const given = await api(`/v1/tabs/${source.id}/control`, 'POST', { controller: 'agent' }, { human: true });
  assert.equal(given.data.handoff.phase, 'reviewed');
  assert.equal(given.data.controller, 'agent');
  await api(`/v1/tabs/${source.id}/control`, 'POST', { controller: 'human' }, { human: true });
  const locked = await api(`/v1/tabs/${source.id}/control`, 'POST', { controller: 'agent' });
  assert.equal(locked.status, 409, 'an explicit human takeover seals the tab to bots');
  assert.match(locked.data.error, /human_has_control/);
  assert.equal((await api(`/v1/tabs/${source.id}/control`, 'POST', { controller: 'agent' }, { human: true })).status, 200,
    'the human hands it back');
  await api(`/v1/tabs/${source.id}/control`, 'POST', { controller: 'human' });
  assert.equal((await api(`/v1/tabs/${source.id}/control`, 'POST', { controller: 'agent' })).status, 200,
    'a bot release stays retakeable');

  const restore = async (url) => {
    const tab = (await api('/v1/tabs', 'POST', { url }, { human: true })).data;
    const checkpoint = { url, title: '', scroll: { x: 0, y: 0 }, drafts: [] };
    await api(`/v1/tabs/${tab.id}/restore`, 'POST', { checkpoint, handoff: { id: tab.id, phase: 'review_required' } }, { human: true });
    return tab;
  };
  const unverified = await restore('http://needs-review.example/');
  const waiting = await api(`/v1/tabs/${unverified.id}/control`, 'POST', { controller: 'agent' });
  assert.equal(waiting.status, 409);
  assert.match(waiting.data.error, /handoff_review_required/);
  await api(`/v1/tabs/${unverified.id}/control`, 'POST', { controller: 'agent' }, { human: true });
  const verified = await restore('http://destination.example/');
  assert.equal((await api(`/v1/tabs/${verified.id}/control`, 'POST', { controller: 'agent' })).status, 200,
    'a verified destination continues without a human step');
});

test('a VPS release with a reason waits for the human, then give-back or 30 minutes reopens it', async () => {
  const host = await startHost({ now: 1000, config: { viewerUrl: `http://${fixtureTailnet}:6080/vnc.html` }, env: { HERMES_OVERSEER_BOT_IDS: 'overseer-1' } });
  const api = host.api;
  const tab = (await api('/v1/tabs', 'POST', { url: 'https://login.example/' })).data;
  const control = (body, human = false) => api(`/v1/tabs/${tab.id}/control`, 'POST', body, { human });
  const asked = await control({ controller: 'human', reason: 'captcha', note: 'Solve the puzzle' });
  assert.equal(asked.status, 200);
  assert.deepEqual(asked.data.handback, { state: 'awaiting_human', reason: 'captcha', note: 'Solve the puzzle', botId: 'bot-a', since: 1000, viewerUrl: `http://${fixtureTailnet}:6080/vnc.html` });
  assert.equal((await control({ controller: 'human', reason: 'nope' })).status, 400);
  for (const body of [{ controller: 'human' }, { controller: 'human', reason: 'login' }]) {
    host.setNow(2000);
    assert.equal((await control(body)).data.handback.since, 1000, 'a repeated release preserves the hold');
  }
  assert.equal((await control({ controller: 'human' }, true)).data.handback.state, 'awaiting_human');
  for (const bot of ['bot-a', 'overseer-1']) {
    for (const operation of ['snapshot', 'screenshot', 'control', 'actions']) {
      const body = operation === 'control' ? { controller: 'agent' } : operation === 'actions' ? { action: 'read', epoch: asked.data.epoch } : undefined;
      const blocked = await api(`/v1/tabs/${tab.id}/${operation}`, body ? 'POST' : 'GET', body, { bot });
      assert.equal(blocked.status, 409, `${bot} ${operation}`);
      assert.match(blocked.data.error, /^awaiting_human/);
    }
  }
  const held = (await api(`/v1/tabs/${tab.id}`)).data;
  const given = await control({ controller: 'agent', giveBack: true, epoch: held.epoch }, true);
  assert.equal(given.data.handback.state, 'human_returned');
  assert.ok(given.data.epoch > held.epoch);
  assert.equal((await api(`/v1/tabs/${tab.id}/snapshot`)).status, 200);
  const reclaimed = await control({ controller: 'agent' });
  assert.equal(reclaimed.status, 200);
  assert.equal(reclaimed.data.handback, null);
  await control({ controller: 'human', reason: 'login' });
  host.setNow(2000 + HANDBACK_MS);
  assert.match((await control({ controller: 'agent' })).data.error, /^awaiting_human/);
  host.setNow(2001 + HANDBACK_MS);
  assert.equal((await control({ controller: 'agent' })).status, 200, 'expiry reopens the tab to a claim');
});

test('malformed control requests leave a login hold untouched', async () => {
  const { api } = await startHost();
  const tab = (await api('/v1/tabs', 'POST', { url: 'https://login.example/' })).data;
  const route = `/v1/tabs/${tab.id}/control`;
  const held = (await api(route, 'POST', { controller: 'human', reason: 'login' })).data;
  for (const body of [{}, { controller: 'unknown' }, { controller: null }]) {
    assert.equal((await api(route, 'POST', body)).status, 400);
    assert.deepEqual((await api(`/v1/tabs/${tab.id}`)).data, held);
    const claim = await api(route, 'POST', { controller: 'agent' });
    assert.equal(claim.status, 409);
    assert.match(claim.data.error, /^awaiting_human/);
  }
});

test('a client closing before its queued action starts gets 499 without sending input', async () => {
  const host = await startHost({ auditActions: true });
  const { api, stub } = host;
  const tab = (await api('/v1/tabs', 'POST', { url: 'https://queue.example/' })).data;
  const gate = stub.pause(message => message.method === 'Page.captureScreenshot');
  const running = api(`/v1/tabs/${tab.id}/screenshot`);
  await gate.entered;
  const req = http.request(host.connection.url + `/v1/tabs/${tab.id}/actions`, { method: 'POST', headers: {
    Authorization: `Bearer ${host.connection.token}`, 'X-Hermes-Bot': 'bot-a', 'Content-Type': 'application/json',
  } });
  req.on('error', () => {});
  try {
    req.end(JSON.stringify({ action: 'press', key: 'a', epoch: tab.epoch }));
    assert.ok(await until(() => host.actions().some(row => row.event === 'received')));
    req.destroy();
    assert.ok(await until(() => host.actions().some(row => row.event === 'closed')));
    gate.release();
    await running;
    assert.ok(await until(() => host.actions().some(row => row.event === 'response')));
    const reply = host.actions().find(row => row.event === 'response');
    assert.equal(reply.status, 499);
    assert.deepEqual(reply.body, { error: 'The request was closed before this action started.' });
    assert.equal(stub.calls.filter(call => call.method.startsWith('Input.')).length, 0);
    const next = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'press', key: 'a', epoch: tab.epoch });
    assert.equal(next.status, 200, 'the queue still accepts a live client');
    assert.ok(stub.calls.some(call => call.method.startsWith('Input.')));
  } finally { req.destroy(); gate.release(); await running; }
});

for (const operation of ['snapshot', 'screenshot']) {
  test(`a new hold refuses an in-flight ${operation} and both queued reads`, async () => {
    const { api, stub } = await startHost();
    const tab = (await api('/v1/tabs', 'POST', { url: 'https://login.example/' })).data;
    const gate = stub.pause(message => operation === 'snapshot'
      ? message.method === 'Runtime.evaluate' && message.params.expression.includes('hw.snapshotReader')
      : message.method === 'Page.captureScreenshot');
    try {
      const running = api(`/v1/tabs/${tab.id}/${operation}`);
      await gate.entered;
      const queued = ['snapshot', 'screenshot'].map(read => api(`/v1/tabs/${tab.id}/${read}`));
      await new Promise(resolve => setTimeout(resolve, 50));
      const readsBeforeHold = stub.calls.filter(call => call.method === 'Page.captureScreenshot' || (call.method === 'Runtime.evaluate' && call.params.expression.includes('hw.snapshotReader'))).length;
      await api(`/v1/tabs/${tab.id}/control`, 'POST', { controller: 'human', reason: 'login' });
      gate.release();
      for (const reply of await Promise.all([running, ...queued])) {
        assert.equal(reply.status, 409);
        assert.match(reply.data.error, /^awaiting_human/);
        assert.equal(reply.data.base64, undefined);
        assert.equal(reply.data.text, undefined);
      }
      assert.equal(stub.calls.filter(call => call.method === 'Page.captureScreenshot' || (call.method === 'Runtime.evaluate' && call.params.expression.includes('hw.snapshotReader'))).length, readsBeforeHold, 'queued reads never reach the page after the hold');
    } finally { gate.release(); }
  });
}

test('a second or stale give-back is a no-op', async () => {
  const host = await startHost({ now: 1000 });
  const api = host.api;
  const tab = (await api('/v1/tabs', 'POST', { url: 'https://login.example/' })).data;
  const control = async (body, human = false) => {
    const response = await api(`/v1/tabs/${tab.id}/control`, 'POST', body, { human });
    return { ...response, data: redactTabForBot(response.data) };
  };
  const held = (await control({ controller: 'human', reason: 'login' })).data;
  const giveBack = { controller: 'agent', giveBack: true, epoch: held.epoch };
  assert.deepEqual((await control({ ...giveBack, epoch: held.epoch - 1 }, true)).data, { ...held, refused: 'stale' }, 'a stale click signals refusal while the human has the tab');
  assert.deepEqual((await api(`/v1/tabs/${tab.id}`)).data, held, 'a stale click preserves the hold and epoch');
  const returned = (await control(giveBack, true)).data;
  assert.equal(returned.handback.state, 'human_returned');
  assert.deepEqual((await control(giveBack, true)).data, returned, 'a completed Give back does not ask the person to retry');
  assert.deepEqual((await api(`/v1/tabs/${tab.id}`)).data, returned, 'a duplicate preserves the epoch and return marker');
  const reclaimed = (await control({ controller: 'agent' })).data;
  assert.deepEqual((await control(giveBack, true)).data, reclaimed, 'a reclaimed tab does not ask the person to retry');
  assert.deepEqual((await api(`/v1/tabs/${tab.id}`)).data, reclaimed, 'a delayed click cannot change a reclaimed tab');
  const next = (await control({ controller: 'human', reason: 'two_factor' })).data;
  assert.deepEqual((await control(giveBack, true)).data, { ...next, refused: 'stale' }, 'an earlier give-back signals the stale epoch');
  assert.deepEqual((await api(`/v1/tabs/${tab.id}`)).data, next, 'an earlier give-back cannot release a new hold');
  host.setNow(1001 + HANDBACK_MS);
  const expired = (await api(`/v1/tabs/${tab.id}`)).data;
  assert.equal(expired.handback, null);
  assert.deepEqual((await control(giveBack, true)).data, expired, 'an expired hold does not ask the person to retry');
  assert.deepEqual((await control({ ...giveBack, epoch: next.epoch }, true)).data, expired, 'expiry cannot be turned into a human return');
});

test('a bot release cannot weaken a human takeover hold', async () => {
  const { api } = await startHost({ env: { ALANS_WAY_VM_MAX_TABS: '1' } });
  const tab = (await api('/v1/tabs', 'POST', { url: 'https://login.example/' })).data;
  await api(`/v1/tabs/${tab.id}/control`, 'POST', { controller: 'human' }, { human: true });
  const release = await api(`/v1/tabs/${tab.id}/control`, 'POST', { controller: 'human', reason: 'login' });
  assert.equal(release.data.handback, null, 'the existing human takeover needs no new hold');
  assert.match((await api(`/v1/tabs/${tab.id}/control`, 'POST', { controller: 'agent' })).data.error, /^human_has_control/);
  const opened = await api('/v1/tabs', 'POST', { url: 'https://other.example/' });
  assert.deepEqual(opened.data.closedTabs || [], [], 'a repeated bot release cannot make the human tab reapable');
  assert.equal((await api(`/v1/tabs/${tab.id}`)).status, 200);
});

test('the cdp action refuses cookie, storage, fetch and script-injection methods', async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: 'http://cdp.example/' })).data;
  for (const method of ['Fetch.enable', 'Storage.getCookies', 'Network.getAllCookies', 'Network.setCookies', 'Page.addScriptToEvaluateOnNewDocument', 'Page.navigateToHistoryEntry', 'DOM.setFileInputFiles']) {
    const refused = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'cdp', method, params: {}, epoch: tab.epoch });
    assert.equal(refused.status, 400, method);
  }
  const gated = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'cdp', method: 'Emulation.setTouchEmulationEnabled', params: { enabled: false }, epoch: tab.epoch });
  assert.equal(gated.status, 403);
  assert.match(gated.data.error, /^commit_required: the DevTools call Emulation\.setTouchEmulationEnabled/);
  assert.ok(!main.stub.calls.some((c) => c.method === 'Emulation.setTouchEmulationEnabled'), 'unapproved emulation never reaches the page');
});

test('back and forward without a history entry are errors and keep refs', async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: 'http://history-empty.example/' })).data;
  const snap = (await api(`/v1/tabs/${tab.id}/snapshot`)).data;
  const back = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'back', epoch: tab.epoch });
  assert.equal(back.status, 400);
  assert.equal(back.data.error, "Cannot go back: no earlier page in this tab's history.");
  const forward = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'forward', epoch: tab.epoch });
  assert.equal(forward.status, 400);
  assert.equal(forward.data.error, "Cannot go forward: no later page in this tab's history.");
  const click = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'click', ref: snap.elements[0].ref, epoch: tab.epoch });
  assert.notEqual(click.status, 409, 'a refused history action must not clear refs');
  assert.ok(!/Stale or unknown/.test(click.data.error || ''), click.data.error);
});

test('a failed read is a tool error; only a truly empty page reads empty', async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: 'http://read-failure.example/' })).data;
  const page = main.stub.pages.get(`stub-session-${tab.targetId}`);
  page.failReads = true;
  const failed = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'read', epoch: tab.epoch });
  assert.equal(failed.status, 503);
  assert.equal(failed.data.error, 'The page could not be read. Retry the read, or close and reopen the tab.');
  page.failReads = false;
  page.text = '';
  const empty = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'read', epoch: tab.epoch });
  assert.equal(empty.status, 200);
  assert.equal(empty.data.text, '', 'a successful read of an empty page still carries empty text');
});

test('a batch over 25 steps is refused before any step runs', async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: 'http://batch-limit.example/' })).data;
  const before = main.stub.calls.length;
  const reply = await api(`/v1/tabs/${tab.id}/actions`, 'POST',
    { action: 'batch', steps: Array(26).fill({ action: 'read' }), epoch: tab.epoch });
  assert.equal(reply.status, 400);
  assert.equal(reply.data.error, 'A batch can hold at most 25 steps; split it.');
  assert.equal(main.stub.calls.length, before, 'no step reached the page');
});

test('agents cannot reach loopback, link-local or metadata addresses; humans still can', async () => {
  for (const url of ['http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1:9465/v1/tabs', 'http://localhost/', 'http://[::1]/']) {
    const refused = await api('/v1/tabs', 'POST', { url });
    assert.equal(refused.status, 400, `open ${url}`);
  }
  const tab = (await api('/v1/tabs', 'POST', { url: 'http://navguard.example/' })).data;
  const act = (body) => api(`/v1/tabs/${tab.id}/actions`, 'POST', { ...body, epoch: tab.epoch });
  assert.equal((await act({ action: 'navigate', url: 'http://169.254.169.254/' })).status, 400);
  assert.equal((await act({ action: 'cdp', method: 'Page.navigate', params: { url: 'http://127.0.0.1/' } })).status, 400);
  assert.equal((await act({ action: 'cdp', method: 'Page.navigate', params: {} })).status, 400);
  assert.equal((await act({ action: 'batch', steps: [{ action: 'navigate', url: 'http://localhost/' }] })).data.results[0].error, 'Agents cannot open loopback, link-local or metadata addresses.');
  const gatedNavigate = await act({ action: 'cdp', method: 'Page.navigate', params: { url: 'navguard.example/ok' } });
  assert.equal(gatedNavigate.status, 403);
  assert.match(gatedNavigate.data.error, /^commit_required: the DevTools call Page\.navigate/);
  assert.ok(!main.stub.calls.some((c) => c.method === 'Page.navigate' && c.params.url === 'https://navguard.example/ok'), 'unapproved cdp navigation never reaches the page');
  const human = await api('/v1/tabs', 'POST', { url: 'http://127.0.0.1:8080/' }, { human: true });
  assert.equal(human.status, 201, 'the human may open a local page');
});

test('the agent token cannot claim to be the human or touch the mirror', async () => {
  const forged = await api('/v1/tabs', 'GET', undefined, { human: true, token: main.connection.token });
  assert.equal(forged.status, 403);
  const mirror = await api('/v1/mirror', 'POST', { bot: 'bot-a', tabs: [] });
  assert.equal(mirror.status, 403, 'mirror writes need the app token');
  assert.equal((await api('/v1/mirror', 'POST', { bot: 'bot-a', tabs: [] }, { human: true })).status, 200);
  const connection = fs.readFileSync(path.join(main.dir, 'connection.json'), 'utf8');
  assert.ok(!connection.includes(main.appToken), 'the agent connection file never carries the app token');
  assert.equal(fs.statSync(path.join(main.dir, 'app-token.json')).mode & 0o777, 0o600);
  const stranger = await fetch(main.connection.url + '/v1/tabs', { headers: { Authorization: 'Bearer nope', 'X-Hermes-Bot': 'bot-a' } });
  assert.equal(stranger.status, 401);
});

test('per-bot credentials cannot impersonate an owner, overseer or human', async () => {
  const host = await startHost();
  const token = 'c'.repeat(64);
  fs.writeFileSync(path.join(host.dir, 'bot-credentials.json'), JSON.stringify({ bots: { isolated: { token, uid: process.getuid() + 1 } } }), { mode: 0o600 });
  assert.equal((await host.api('/v1/tabs', 'GET', undefined, { bot: 'isolated', token })).status, 200);
  for (const bot of ['bot-a', 'overseer-1', '']) for (const route of ['/v1/status', '/v1/tabs', '/v1/restore'])
    assert.equal((await host.api(route, 'GET', undefined, { bot, token })).status, 401);
  assert.equal((await host.api('/v1/tabs', 'GET', undefined, { bot: 'isolated', token, human: true })).status, 403);
  fs.writeFileSync(path.join(host.dir, 'bot-credentials.json'), JSON.stringify({ bots: {} }));
  assert.equal((await host.api('/v1/tabs', 'GET', undefined, { bot: 'isolated', token })).status, 401);
});

test('VM desktop tools use the authenticated broker and one lease across bot users', async () => {
  const host = await startHost();
  const a = 'a'.repeat(64), b = 'b'.repeat(64);
  fs.writeFileSync(path.join(host.dir, 'bot-credentials.json'), JSON.stringify({ bots: {
    a: { token: a, uid: process.getuid() + 1 }, b: { token: b, uid: process.getuid() + 2 },
  } }), { mode: 0o600 });
  const actor = (bot, token) => ({ bot, token });
  assert.equal((await host.api('/v1/status', 'GET', undefined, actor('a', a))).data.capabilities.includes('computer'), true);
  const apps = await host.api('/v1/computer/apps', 'GET', undefined, actor('a', a));
  assert.equal(apps.status, 200);
  assert.equal(apps.data.apps[0].name, 'in-process-marker', 'the fake helper runs in the broker process');
  assert.equal((await host.api('/v1/computer/1/action', 'POST', { action: 'key', key: 'Enter' }, actor('a', a))).status, 200);
  assert.equal((await host.api('/v1/computer/1/action', 'POST', { action: 'key', key: 'Enter' }, actor('b', b))).status, 409);
  assert.equal((await host.api('/v1/computer/1/snapshot', 'GET', undefined, actor('b', b))).status, 200);
  assert.equal((await host.api('/v1/computer/1/action', 'POST', {}, actor('b', a))).status, 401);
});

test('request mode sends the app token only for human and mirror operations', async () => {
  const run = (input) => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, '../scripts/vps-browser-host.cjs'), 'request'], { env: { ...process.env, HERMES_VPS_BROWSER_DATA: main.dir } });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.on('close', () => resolve(JSON.parse(out)));
    child.stdin.end(JSON.stringify(input));
  });
  const human = await run({ path: '/v1/tabs', human: true, botId: 'bot-a' });
  assert.equal(human.status, 200);
  assert.ok(human.data.tabs.some((t) => t.botId === 'bot-b'), 'human lists every bot');
  const agent = await run({ path: '/v1/tabs', botId: 'bot-b' });
  assert.ok(agent.data.tabs.every((t) => t.botId === 'bot-b'));
  assert.equal((await run({ path: '/v1/mirror', method: 'POST', body: { bot: 'bot-a', tabs: [] }, botId: 'bot-a' })).status, 200, 'mirror push is an app operation');
});

test('request mode answers in ASCII only so a PowerShell shell cannot mangle UTF-8', async () => {
  const run = (input) => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, '../scripts/vps-browser-host.cjs'), 'request'], { env: { ...process.env, HERMES_VPS_BROWSER_DATA: main.dir } });
    const chunks = [];
    child.stdout.on('data', (c) => chunks.push(c));
    child.on('close', () => resolve(Buffer.concat(chunks)));
    child.stdin.end(JSON.stringify(input));
  });
  const tab = (await api('/v1/tabs', 'POST', { url: 'http://ascii.example/' })).data;
  const info = { targetInfo: { targetId: tab.targetId, type: 'page', url: 'http://ascii.example/', title: 'Caf\u00e9 \u65e5\u672c \ud83d\ude00' } };
  main.stub.send('Target.targetInfoChanged', info);
  await until(async () => (await api(`/v1/tabs/${tab.id}`)).data.title === 'Café 日本 😀');
  const raw = await run({ path: '/v1/tabs', human: true, botId: 'bot-a' });
  assert.ok(raw.every((byte) => byte < 0x80), 'every byte is ASCII');
  const listed = JSON.parse(raw.toString('latin1')).data.tabs.find((t) => t.id === tab.id);
  assert.equal(listed.title, 'Caf\u00e9 \u65e5\u672c \ud83d\ude00', 'the escapes decode back to the same text');
});

test('title and address changes keep the snapshot refs; a navigation the host drives drops them', async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: 'http://refs.example/' })).data;
  const snap = (await api(`/v1/tabs/${tab.id}/snapshot`)).data;
  const click = () => api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'click', ref: snap.elements[0].ref, epoch: tab.epoch });
  const info = (url, title) => ({ targetInfo: { targetId: tab.targetId, type: 'page', url, title } });
  main.stub.send('Target.targetInfoChanged', info('http://refs.example/', 'New title (1)'));
  await until(async () => (await api(`/v1/tabs/${tab.id}`)).data.title === 'New title (1)');
  const kept = await click();
  assert.ok(!/Stale or unknown/.test(kept.data.error || ''), 'unread-count title churn must not invalidate refs');
  // An in-page route change keeps the document; the page's ref store answers
  // for the controls it replaced, so the host does not void every ref.
  main.stub.send('Target.targetInfoChanged', info('http://refs.example/next', 'Next'));
  await until(async () => (await api(`/v1/tabs/${tab.id}`)).data.url === 'http://refs.example/next');
  const routed = await click();
  assert.ok(!/Stale or unknown/.test(routed.data.error || ''), 'a route change is not a reason to void refs');
  await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'navigate', url: 'http://refs.example/other', epoch: tab.epoch });
  const dropped = await click();
  assert.equal(dropped.status, 409);
  assert.match(dropped.data.error, /Stale or unknown/);
});

test('a repeat snapshot numbers new refs after the ones the tab issued', async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: 'http://restamp.example/' })).data;
  const first = main.stub.calls.length;
  await api(`/v1/tabs/${tab.id}/snapshot`);
  const read = (from) => main.stub.calls.slice(from).find((c) => c.method === 'Runtime.evaluate' && c.params.expression.includes('hw.snapshotReader'));
  assert.match(read(first).params.expression, /"seed":0/);
  const before = main.stub.calls.length;
  await api(`/v1/tabs/${tab.id}/snapshot`);
  assert.match(read(before).params.expression, /"seed":1/, 'the seed is the highest ref the page reported');
});

test('a failed navigation closes the tab it opened instead of leaking it', async () => {
  const before = (await api('/v1/tabs')).data.tabs.length;
  const failed = await api('/v1/tabs', 'POST', { url: 'http://fail.example/' });
  assert.equal(failed.status, 502);
  assert.equal((await api('/v1/tabs')).data.tabs.length, before);
  const created = main.stub.calls.filter((c) => c.method === 'Target.createTarget').length;
  const closed = main.stub.calls.filter((c) => c.method === 'Target.closeTarget').map((c) => c.params.targetId);
  assert.ok(closed.includes(`stub-target-${created}`), 'the half-opened target is closed');
});

test('a restarted broker reopens tabs whose targets are gone and keeps agent control', async () => {
  const saved = (id, targetId, extra) => ({ id, targetId, title: 'Saved', url: 'http://saved.example/' + id, botId: 'bot-a', allowedBots: [], controller: 'agent', epoch: 3, host: 'vps', ...extra });
  const host = await startHost({
    tabs: [saved('t-alive', 'alive-1'), saved('t-gone', 'gone-1'), saved('t-human', 'gone-2', { controller: 'human' }), saved('t-locked', 'gone-3', { controller: 'human', humanLock: true })],
    targets: [{ targetId: 'alive-1', type: 'page', url: 'http://alive.example/', title: 'Alive' }],
  });
  const list = (await host.api('/v1/tabs')).data.tabs;
  const by = Object.fromEntries(list.map((t) => [t.id, t]));
  assert.deepEqual(Object.keys(by).sort(), ['t-alive', 't-gone', 't-human', 't-locked']);
  assert.equal(by['t-alive'].url, 'http://alive.example/');
  for (const id of ['t-alive', 't-gone']) {
    assert.equal(by[id].controller, 'agent', `${id} stays with the agent`);
    assert.equal(by[id].epoch, 4, `${id} epoch moves on so stale refs are refused`);
  }
  assert.equal(by['t-human'].controller, 'human');
  assert.notEqual(by['t-gone'].targetId, 'gone-1');
  assert.ok(host.stub.calls.some((c) => c.method === 'Page.navigate' && c.params.url === 'http://saved.example/t-gone'), 'the saved URL is reopened');
  assert.equal((await host.api(`/v1/tabs/${list.find((t) => t.id === 't-gone').id}/snapshot`)).status, 200);
  const locked = await host.api(`/v1/tabs/${by['t-locked'].id}/control`, 'POST', { controller: 'agent' });
  assert.equal(locked.status, 409, 'a persisted takeover seal survives the restart');
  assert.match(locked.data.error, /human_has_control/);
  const plain = await host.api(`/v1/tabs/${by['t-human'].id}/control`, 'POST', { controller: 'agent' });
  assert.equal(plain.status, 200, 'a human-held tab that was never sealed stays claimable');
});

test('a port collision exits with a clear message and a distinct status', async () => {
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-vps-host-'));
    const stub = createStubCdp();
    await new Promise((r) => stub.listen(0, '127.0.0.1', r));
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ cdpUrl: `http://127.0.0.1:${stub.address().port}`, port }));
    const child = spawn(process.execPath, [path.join(__dirname, '../scripts/vps-browser-host.cjs'), 'serve'], { env: { ...process.env, HERMES_VPS_BROWSER_DATA: dir }, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += c; });
    const code = await new Promise((r) => child.on('close', r));
    stub.close();
    assert.equal(code, 78);
    assert.match(stderr, new RegExp(`127\\.0\\.0\\.1:${port}.*already in use`));
  } finally { probe.close(); }
});

test('a mirrored bot restores its tabs with cookies, scroll and drafts, once', async () => {
  const host = await startHost();
  const future = Math.floor(Date.now() / 1000) + 3600;
  const cookie = (extra) => ({ name: 'sid', value: 'abc', domain: '.shop.example', path: '/', expires: -1, httpOnly: true, secure: true, session: true, sameSite: 'Lax', ...extra });
  const tabsBody = [
    { id: 'mac-1', url: 'https://shop.example/cart', title: 'Cart', scroll: { x: 0, y: 120 },
      drafts: [{ selector: '#note', tag: 'INPUT', type: 'text', editable: false, value: 'hello' }, { selector: '#pw', tag: 'INPUT', type: 'password', editable: false, value: 'hunter2' }],
      cookies: [cookie(), cookie({ name: 'host', domain: 'shop.example', session: false, expires: future, sameSite: 'None' }), cookie({ name: 'old', session: false, expires: 5 })] },
    { id: 'mac-2', url: 'http://127.0.0.1/admin', title: 'Local', scroll: { x: 0, y: 0 }, drafts: [], cookies: [] },
  ];
  assert.equal((await host.api('/v1/mirror', 'POST', { bot: 'bot-m', tabs: tabsBody }, { human: true })).status, 200);
  const stored = JSON.parse(fs.readFileSync(path.join(host.dir, 'mirror.json'), 'utf8')).bots['bot-m'];
  assert.equal(fs.statSync(path.join(host.dir, 'mirror.json')).mode & 0o777, 0o600);
  assert.ok(stored.updatedAt > 0);
  assert.deepEqual(stored.tabs[0].drafts.map((d) => d.selector), ['#note'], 'password fields are never stored');

  const asStranger = await host.api('/v1/restore', 'POST', { bot: 'bot-m' }, { bot: 'bot-x' });
  assert.equal(asStranger.status, 403);
  const first = await host.api('/v1/restore', 'POST', { bot: 'bot-m' }, { bot: 'bot-m' });
  assert.equal(first.status, 200);
  assert.deepEqual(Object.keys(first.data.map), ['mac-1'], 'a loopback page is not reopened for the agent');
  const vmTab = first.data.map['mac-1'];
  const calls = host.stub.calls;
  const cookieCall = calls.find((c) => c.method === 'Network.setCookies');
  assert.deepEqual(cookieCall.params.cookies.map((c) => c.name), ['sid', 'host'], 'expired cookies are skipped');
  assert.equal(cookieCall.params.cookies[0].domain, '.shop.example');
  assert.equal(cookieCall.params.cookies[0].expires, undefined, 'a session cookie carries no expiry');
  assert.equal(cookieCall.params.cookies[1].url, 'https://shop.example/', 'a host-only cookie is set by url');
  assert.ok(calls.indexOf(cookieCall) < calls.findIndex((c) => c.method === 'Page.navigate' && c.params.url === 'https://shop.example/cart'), 'cookies land before the page loads');
  assert.ok(calls.some((c) => c.method === 'Runtime.evaluate' && c.params.expression.includes('"y":120') && c.params.expression.includes('hello') && !c.params.expression.includes('hunter2')), 'scroll and drafts are restored');
  const listed = (await host.api('/v1/tabs', 'GET', undefined, { bot: 'bot-m' })).data.tabs;
  assert.deepEqual(listed.map((t) => [t.id, t.controller, t.url]), [[vmTab, 'agent', 'https://shop.example/cart']]);
  // Ids are random hex and can hold the substring 'abc' by chance, so compare
  // the fields an agent could actually read.
  assert.ok(!JSON.stringify(listed.map(({ id, targetId, ...rest }) => rest)).includes('abc'), 'cookies are never readable through the tab API');

  const created = () => calls.filter((c) => c.method === 'Target.createTarget').length;
  const before = created();
  const second = await host.api('/v1/restore', 'POST', { bot: 'bot-m' }, { bot: 'bot-m' });
  assert.deepEqual(second.data.map, first.data.map, 'a second restore returns the same map');
  assert.equal(created(), before, 'and opens nothing new');
  const parallel = await Promise.all([1, 2].map(() => host.api('/v1/restore', 'POST', { bot: 'bot-m' }, { human: true })));
  assert.deepEqual(parallel.map((r) => r.data.map), [first.data.map, first.data.map]);

  await host.api(`/v1/tabs/${vmTab}`, 'DELETE', undefined, { bot: 'bot-m', epoch: 1 });
  const reopened = await host.api('/v1/restore', 'POST', { bot: 'bot-m' }, { bot: 'bot-m' });
  assert.notEqual(reopened.data.map['mac-1'], vmTab, 'a closed restored tab is reopened');
  assert.deepEqual((await host.api('/v1/restore', 'POST', { bot: 'nobody' }, { human: true })).data.map, {});
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// The stub socket records the broker's replies asynchronously; await the
// condition instead of trusting a fixed sleep on a busy runner.
const until = async (fn, ms = 10000) => {
  for (const deadline = Date.now() + ms; ;) {
    const value = await fn();
    if (value || Date.now() > deadline) return value;
    await wait(20);
  }
};
const sessionOf = (tab) => `stub-session-${tab.targetId}`;

test('a page that lands on a blocked address is sent back to about:blank, and such popups are closed', async () => {
  const host = await startHost();
  const tab = (await host.api('/v1/tabs', 'POST', { url: 'http://landing.example/' })).data;
  const navigations = () => host.stub.calls.filter((c) => c.method === 'Page.navigate' && c.sessionId === sessionOf(tab));
  for (const url of ['http://127.0.0.1:8082/secret', 'http://169.254.169.254/latest/meta-data/']) {
    const before = navigations().length;
    host.stub.send('Target.targetInfoChanged', { targetInfo: { targetId: tab.targetId, type: 'page', url, title: '' } });
    await until(() => navigations().length > before);
    assert.deepEqual(navigations().slice(before).map((c) => c.params.url), ['about:blank'], url);
  }
  const noted = (await host.api(`/v1/tabs/${tab.id}`)).data;
  assert.equal(noted.blocked.url, 'http://169.254.169.254/latest/meta-data/');
  assert.match(noted.blocked.reason, /loopback, link-local or metadata/);

  host.stub.send('Target.targetCreated', { targetInfo: { targetId: 'popup-bad', type: 'page', url: 'http://127.0.0.1:8082/secret', title: '', openerId: tab.targetId } });
  host.stub.send('Target.targetCreated', { targetInfo: { targetId: 'popup-ok', type: 'page', url: 'http://popup.example/', title: '', openerId: tab.targetId } });
  await until(() => host.stub.calls.some((c) => c.method === 'Target.closeTarget' && c.params.targetId === 'popup-bad'));
  // The good popup's attach is asynchronous too, so list it by condition.
  const urls = await until(async () => {
    const listed = (await host.api('/v1/tabs')).data.tabs.map((t) => t.url);
    return listed.includes('http://popup.example/') && listed;
  });
  assert.ok(urls && !urls.some((u) => u.includes('127.0.0.1')));

  const mine = (await host.api('/v1/tabs', 'POST', { url: 'http://mine.example/' }, { human: true })).data;
  const before = host.stub.calls.filter((c) => c.method === 'Page.navigate' && c.sessionId === sessionOf(mine)).length;
  host.stub.send('Target.targetInfoChanged', { targetInfo: { targetId: mine.targetId, type: 'page', url: 'http://127.0.0.1:3000/', title: '' } });
  // The reported url updates inside the same handler that would navigate, so
  // the readback proves the event was processed without racing it.
  await until(async () => (await host.api(`/v1/tabs/${mine.id}`, 'GET', undefined, { human: true })).data.url === 'http://127.0.0.1:3000/');
  assert.equal(host.stub.calls.filter((c) => c.method === 'Page.navigate' && c.sessionId === sessionOf(mine)).length, before, 'the human may browse local pages');
});

test('every request an agent tab makes is checked before it leaves, redirects, userinfo and subresources included', async () => {
  const host = await startHost();
  const tab = (await host.api('/v1/tabs', 'POST', { url: 'http://redir.example/' })).data;
  const enable = host.stub.calls.find((c) => c.method === 'Fetch.enable' && c.sessionId === sessionOf(tab));
  assert.deepEqual(enable.params.patterns, [{ urlPattern: '*' }], 'all resource types, not just documents');
  const paused = async (url, sessionId = sessionOf(tab), resourceType = 'XHR') => {
    const replies = () => host.stub.calls.filter((c) => /^Fetch\.(failRequest|continueRequest)$/.test(c.method) && c.params.requestId === url).map((c) => c.method);
    host.stub.send('Fetch.requestPaused', { requestId: url, request: { url }, resourceType }, sessionId);
    await until(() => replies().length);
    return replies();
  };
  for (const url of ['http://127.0.0.1:8082/secret', 'http://[::1]/x', 'http://u:p@127.0.0.1:8082/cred', 'http://2130706433/dec', 'http://169.254.169.254/latest'])
    assert.deepEqual(await paused(url, sessionOf(tab), 'Document'), ['Fetch.failRequest'], url);
  assert.deepEqual(await paused('http://localhost:9/img', sessionOf(tab), 'Image'), ['Fetch.failRequest']);
  assert.deepEqual(await paused('https://ok.example/x'), ['Fetch.continueRequest']);
  assert.deepEqual(await paused('https://user:pw@ok.example/x'), ['Fetch.continueRequest'], 'userinfo on a public host is not the barrier');
  assert.deepEqual(await paused('data:text/plain,hi'), ['Fetch.continueRequest']);
  const mine = (await host.api('/v1/tabs', 'POST', { url: 'http://mine2.example/' }, { human: true })).data;
  assert.ok(!host.stub.calls.some((c) => c.method === 'Fetch.enable' && c.sessionId === sessionOf(mine)), 'human tabs are not intercepted at all');
  assert.deepEqual(await paused('http://127.0.0.1:3000/dev', sessionOf(mine)), ['Fetch.continueRequest']);
  await host.api(`/v1/tabs/${mine.id}/control`, 'POST', { controller: 'agent' }, { human: true });
  assert.ok(host.stub.calls.some((c) => c.method === 'Fetch.enable' && c.sessionId === sessionOf(mine)), 'taking a tab for an agent turns the filter on');
  assert.ok(host.stub.calls.some((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument' && c.sessionId === sessionOf(mine)), 'and seeds the settle tracker for new documents');
  await host.api(`/v1/tabs/${mine.id}/control`, 'POST', { controller: 'human' }, { human: true });
  assert.ok(host.stub.calls.some((c) => c.method === 'Fetch.disable' && c.sessionId === sessionOf(mine)), 'and giving it back turns it off');
  assert.ok(host.stub.calls.some((c) => /^Page\.remove(All)?ScriptsToEvaluateOnNewDocument$/.test(c.method) && c.sessionId === sessionOf(mine)), 'and lifts the seed');
  const refused = await host.api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'cdp', method: 'Fetch.disable', epoch: tab.epoch });
  assert.equal(refused.status, 400, 'the agent cannot switch the filter off');
});

test('attaching an agent popup starts its idle clock', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../scripts/vps-browser-host.cjs'), 'utf8');
  const attach = vm.runInNewContext(source.slice(source.indexOf('async function attach('), source.indexOf('  const newTarget =')) + '\nattach', {
    Date: { now: () => 1000000 }, tabs: new Map(), sessionOwner: new Map(), AUTO_ATTACH: {},
    cdp: { listeners: new Set(), page: async () => ({ sessionId: 's', command: async () => ({}) }) },
    clearUnresponsiveTab: () => {}, syncFetch: async () => {}, syncTrack: async () => {},
  });
  assert.equal((await attach({ id: 'popup', targetId: 'target', controller: 'agent' })).agentSince, 1000000);
  assert.equal((await attach({ id: 'old', targetId: 'target', controller: 'agent', agentSince: 900000 })).agentSince, 900000);
  assert.equal((await attach({ id: 'human', targetId: 'target', controller: 'human' })).agentSince, undefined);
});

test('popups and frames are guarded from their first request, before the page resumes', async () => {
  const host = await startHost();
  const tab = (await host.api('/v1/tabs', 'POST', { url: 'http://opener.example/' })).data;
  assert.ok(host.stub.calls.some((c) => c.method === 'Target.setAutoAttach' && !c.sessionId && c.params.waitForDebuggerOnStart), 'browser-level auto-attach catches new pages');
  assert.ok(host.stub.calls.some((c) => c.method === 'Target.setAutoAttach' && c.sessionId === sessionOf(tab) && c.params.waitForDebuggerOnStart), 'page-level auto-attach catches frames and workers');
  const order = (sessionId) => host.stub.calls.filter((c) => c.sessionId === sessionId).map((c) => c.method);
  host.stub.send('Target.attachedToTarget', { sessionId: 'auto-popup', waitingForDebugger: true, targetInfo: { targetId: 'popup-1', type: 'page', url: '', openerId: tab.targetId } });
  await until(() => order('auto-popup').includes('Runtime.runIfWaitingForDebugger'));
  assert.deepEqual(order('auto-popup').filter((m) => m !== 'Target.setAutoAttach'), ['Fetch.enable', 'Page.addScriptToEvaluateOnNewDocument', 'Runtime.runIfWaitingForDebugger'], 'the filter and settle seed are on before the popup is released');
  host.stub.send('Target.attachedToTarget', { sessionId: 'auto-frame', waitingForDebugger: true, targetInfo: { targetId: 'frame-1', type: 'iframe', url: 'http://127.0.0.1:8082/' } }, sessionOf(tab));
  await until(() => order('auto-frame').includes('Runtime.runIfWaitingForDebugger'));
  assert.deepEqual(order('auto-frame').filter((m) => m !== 'Target.setAutoAttach'), ['Fetch.enable', 'Page.addScriptToEvaluateOnNewDocument', 'Runtime.runIfWaitingForDebugger'], 'a cross-process frame of an agent page is guarded');
  host.stub.send('Fetch.requestPaused', { requestId: 'frame-req', request: { url: 'http://127.0.0.1:8082/in-frame' }, resourceType: 'Document' }, 'auto-frame');
  assert.ok(await until(() => host.stub.calls.some((c) => c.method === 'Fetch.failRequest' && c.sessionId === 'auto-frame')), 'the frame request is denied');
  const mine = (await host.api('/v1/tabs', 'POST', { url: 'http://human-opener.example/' }, { human: true })).data;
  host.stub.send('Target.attachedToTarget', { sessionId: 'auto-human', waitingForDebugger: true, targetInfo: { targetId: 'popup-2', type: 'page', url: '', openerId: mine.targetId } });
  host.stub.send('Target.attachedToTarget', { sessionId: 'auto-stranger', waitingForDebugger: true, targetInfo: { targetId: 'popup-3', type: 'page', url: '' } });
  await until(() => order('auto-human').includes('Runtime.runIfWaitingForDebugger') && order('auto-stranger').includes('Runtime.runIfWaitingForDebugger'));
  for (const id of ['auto-human', 'auto-stranger']) {
    assert.ok(!order(id).includes('Fetch.enable'), id + ' is not filtered');
    assert.ok(order(id).includes('Runtime.runIfWaitingForDebugger'), id + ' is still released');
  }
});

test('a mirrored page that redirects to a login is reported for review', async () => {
  const host = await startHost();
  const tab = (url) => ({ id: 'mac-r', url, title: '', scroll: { x: 0, y: 0 }, drafts: [], cookies: [] });
  await host.api('/v1/mirror', 'POST', { bot: 'bot-r', tabs: [tab('https://redirect.example/account')] }, { human: true });
  const restored = await host.api('/v1/restore', 'POST', { bot: 'bot-r' }, { bot: 'bot-r' });
  assert.equal(restored.data.verification['mac-r'], 'review_required');
});

test('stale mirror entries are pruned at startup and never restored', async () => {
  const entry = (age) => ({ updatedAt: Date.now() - age, tabs: [{ id: 'm1', url: 'https://old.example/', title: '', scroll: { x: 0, y: 0 }, drafts: [], cookies: [] }], restored: {} });
  const host = await startHost({ mirror: { 'bot-old': entry(25 * 3600000), 'bot-new': entry(3600000) } });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(host.dir, 'mirror.json'))).bots), ['bot-new']);
  assert.deepEqual((await host.api('/v1/restore', 'POST', { bot: 'bot-old' }, { bot: 'bot-old' })).data.map, {});
  assert.deepEqual(Object.keys((await host.api('/v1/restore', 'POST', { bot: 'bot-new' }, { bot: 'bot-new' })).data.map), ['m1']);
});

test('an unchanged mirror refresh keeps it live without replaying the checkpoint over VM work', async () => {
  const host = await startHost({ now: 1000 });
  const body = { bot: 'bot-refresh', tabs: [{ id: 'mac-refresh', url: 'https://task.example/', scroll: { x: 0, y: 0 }, drafts: [], cookies: [] }] };
  const push = () => host.api('/v1/mirror', 'POST', body, { human: true });
  const restore = () => host.api('/v1/restore', 'POST', { bot: body.bot }, { bot: body.bot });
  await push();
  const first = await restore();
  const navigations = () => host.stub.calls.filter(c => c.method === 'Page.navigate').length;
  const before = navigations();
  host.setNow(1000 + 25 * 3600000);
  await push();
  assert.deepEqual((await restore()).data.map, first.data.map);
  assert.equal(navigations(), before, 'refreshing an unchanged checkpoint must not navigate or replay drafts');
  const stored = JSON.parse(fs.readFileSync(path.join(host.dir, 'mirror.json'))).bots[body.bot];
  assert.equal(stored.updatedAt, 1000, 'checkpoint revision stays unchanged');
  assert.equal(stored.refreshedAt, 1000 + 25 * 3600000, 'liveness is tracked independently');
});

test('a newer mirror is re-applied to the tab a previous restore opened', async () => {
  const host = await startHost();
  const tab = (url, y) => ({ id: 'mac-n', url, title: '', scroll: { x: 0, y }, drafts: [], cookies: [] });
  await host.api('/v1/mirror', 'POST', { bot: 'bot-n', tabs: [tab('https://news.example/a', 10)] }, { human: true });
  const first = (await host.api('/v1/restore', 'POST', { bot: 'bot-n' }, { bot: 'bot-n' })).data.map['mac-n'];
  const navs = () => host.stub.calls.filter((c) => c.method === 'Page.navigate').length;
  const after = navs();
  assert.equal((await host.api('/v1/restore', 'POST', { bot: 'bot-n' }, { bot: 'bot-n' })).data.map['mac-n'], first);
  assert.equal(navs(), after, 'an unchanged mirror is not re-applied');
  await wait(5);
  await host.api('/v1/mirror', 'POST', { bot: 'bot-n', tabs: [tab('https://news.example/b', 99)] }, { human: true });
  const created = host.stub.calls.filter((c) => c.method === 'Target.createTarget').length;
  assert.equal((await host.api('/v1/restore', 'POST', { bot: 'bot-n' }, { bot: 'bot-n' })).data.map['mac-n'], first, 'the same VM tab is reused');
  assert.equal(host.stub.calls.filter((c) => c.method === 'Target.createTarget').length, created);
  assert.equal(host.stub.calls.filter((c) => c.method === 'Page.navigate').at(-1).params.url, 'https://news.example/b');
  assert.ok(host.stub.calls.some((c) => c.method === 'Runtime.evaluate' && c.params.expression.includes('"y":99')), 'the newer scroll is applied');
  assert.equal((await host.api(`/v1/tabs/${first}`, 'GET', undefined, { bot: 'bot-n' })).data.controller, 'agent');
});

test('one malformed cookie does not stop the rest being set', async () => {
  const host = await startHost();
  const cookie = (name) => ({ name, value: 'v', domain: '.jar.example', path: '/', expires: -1, httpOnly: false, secure: true, session: true });
  await host.api('/v1/mirror', 'POST', { bot: 'bot-c', tabs: [{ id: 'mac-c', url: 'https://jar.example/', title: '', scroll: { x: 0, y: 0 }, drafts: [], cookies: [cookie('good1'), cookie('bad'), cookie('good2')] }] }, { human: true });
  const restored = await host.api('/v1/restore', 'POST', { bot: 'bot-c' }, { bot: 'bot-c' });
  assert.ok(restored.data.map['mac-c'], 'the tab still opens');
  const singles = host.stub.calls.filter((c) => c.method === 'Network.setCookie').map((c) => c.params.name);
  assert.deepEqual(singles, ['good1', 'bad', 'good2'], 'falls back to one cookie at a time');
});

test('a restore of several slow pages runs in parallel and reports them for review', { timeout: 40000 }, async () => {
  const host = await startHost();
  const tabs = [1, 2, 3, 4].map((n) => ({ id: `slow-${n}`, url: `https://slow.example/${n}`, title: '', scroll: { x: 0, y: 0 }, drafts: [], cookies: [] }));
  await host.api('/v1/mirror', 'POST', { bot: 'bot-s', tabs }, { human: true });
  const started = Date.now();
  const restored = await host.api('/v1/restore', 'POST', { bot: 'bot-s' }, { bot: 'bot-s' });
  const took = Date.now() - started;
  assert.equal(Object.keys(restored.data.map).length, 4, 'every tab is opened');
  assert.ok(tabs.every((t) => restored.data.verification[t.id] === 'review_required'));
  // Serial would cost four full 5s load budgets plus eval round-trips; under
  // a loaded runner those trips stretch, so the bound stays well under serial.
  assert.ok(took >= 4500 && took < 15000, `four 5s waits overlap (took ${took}ms)`);
  const again = Date.now();
  const second = await host.api('/v1/restore', 'POST', { bot: 'bot-s' }, { bot: 'bot-s' });
  assert.deepEqual(second.data.map, restored.data.map);
  assert.ok(Date.now() - again < 5000, 'an idempotent repeat does not wait again');
});

test('a restore never takes a tab back from the human or overwrites agent work', async () => {
  const host = await startHost();
  const tab = (url, y) => ({ id: 'mac-h', url, title: '', scroll: { x: 0, y }, drafts: [], cookies: [] });
  const restore = () => host.api('/v1/restore', 'POST', { bot: 'bot-h' }, { bot: 'bot-h' });
  const navs = () => host.stub.calls.filter((c) => c.method === 'Page.navigate').length;
  await host.api('/v1/mirror', 'POST', { bot: 'bot-h', tabs: [tab('https://held.example/a', 0)] }, { human: true });
  const vm = (await restore()).data.map['mac-h'];
  const epoch = (await host.api(`/v1/tabs/${vm}`, 'GET', undefined, { bot: 'bot-h' })).data.epoch;

  const taken = await host.api(`/v1/tabs/${vm}/control`, 'POST', { controller: 'human' }, { human: true });
  await wait(5);
  await host.api('/v1/mirror', 'POST', { bot: 'bot-h', tabs: [tab('https://held.example/b', 50)] }, { human: true });
  const before = navs();
  const again = await restore();
  assert.equal(again.data.map['mac-h'], vm);
  assert.equal(again.data.verification['mac-h'], 'human_has_control');
  assert.equal(navs(), before, 'a human-held tab is not navigated');
  const held = (await host.api(`/v1/tabs/${vm}`, 'GET', undefined, { bot: 'bot-h' })).data;
  assert.equal(held.controller, 'human');
  assert.equal(held.epoch, taken.data.epoch, 'no epoch bump either');

  await host.api(`/v1/tabs/${vm}/control`, 'POST', { controller: 'agent' }, { human: true });
  const live = (await host.api(`/v1/tabs/${vm}`, 'GET', undefined, { bot: 'bot-h' })).data;
  await host.api(`/v1/tabs/${vm}/actions`, 'POST', { action: 'navigate', url: 'https://agent-went-here.example/', epoch: live.epoch }, { bot: 'bot-h' });
  await wait(5);
  await host.api('/v1/mirror', 'POST', { bot: 'bot-h', tabs: [tab('https://held.example/c', 70)] }, { human: true });
  const beforeWork = navs();
  const kept = await restore();
  assert.equal(kept.data.map['mac-h'], vm);
  assert.equal(navs(), beforeWork, 'a tab the agent has moved on with is left alone');
  assert.ok(epoch >= 1);
});

for (const stop of ['cancel', 'deadline']) test(`a VM batch ${stop} preserves finished steps and skips the remaining input`, { timeout: 10000 }, async () => {
  const host = await startHost({ auditActions: true });
  const tab = (await host.api('/v1/tabs', 'POST', { url: 'https://batch.example/' })).data;
  const gate = host.stub.pause(call => call.method === 'Emulation.setDeviceMetricsOverride');
  const controller = new AbortController();
  const response = fetch(host.connection.url + `/v1/tabs/${tab.id}/actions`, {
    method: 'POST', signal: controller.signal,
    headers: { Authorization: `Bearer ${host.connection.token}`, 'X-Hermes-Bot': 'bot-a', 'Content-Type': 'application/json',
      ...(stop === 'deadline' ? { 'X-Alans-Way-Remaining-Ms': '100' } : {}) },
    body: JSON.stringify({ action: 'batch', epoch: tab.epoch, steps: [
      { action: 'viewport', width: 800, height: 600 },
      { action: 'viewport', width: 801, height: 600 },
    ] }),
  }).catch(error => error);
  try {
    await gate.entered;
    if (stop === 'cancel') controller.abort();
    for (let i = 0; i < 100 && stop === 'cancel' && !host.actions().some(row => row.event === 'closed'); i++) await new Promise(resolve => setTimeout(resolve, 10));
    if (stop === 'deadline') await new Promise(resolve => setTimeout(resolve, 150));
  } finally { gate.release(); }
  await response;
  for (let i = 0; i < 100 && !host.actions().some(row => row.event === 'response'); i++) await new Promise(resolve => setTimeout(resolve, 10));
  const reply = host.actions().find(row => row.event === 'response')?.body;
  assert.ok(reply, 'host records the partial reply even after disconnect');
  assert.equal(reply.results[0].ok, true);
  assert.equal(reply.results[1].ok, false);
  assert.equal(reply.results[1].code, stop === 'cancel' ? 'cancelled' : 'timeout');
  assert.match(reply.results[1].error, /remaining steps did not run/);
  assert.equal(host.stub.calls.filter(call => call.method === 'Emulation.setDeviceMetricsOverride').length, 1);
});

// Lid close mid-task, end to end against the real broker: the app's mirror
// pusher, the router's restore call, the woken app's retire check and Move back.
test('a task interrupted by host loss resumes on the VM, and the woken Mac retires its copy', async () => {
  const host = await startHost();
  const electronSid = { name: 'sid', value: 'crm-session', domain: '.crm.example', hostOnly: false, path: '/', secure: true, httpOnly: true, session: true, sameSite: 'lax' };
  let macTabs = [{ id: 'mac-h', url: 'https://crm.example/deal/7', title: 'Deal 7', scroll: { x: 0, y: 300 },
    drafts: [{ selector: '#note', tag: 'TEXTAREA', type: 'textarea', editable: false, value: 'half typed' }], cookies: [toCdpCookie(electronSid)] }];
  const push = createMirrorPusher({ collect: async () => new Map([['bot-h', macTabs]]), push: (bot, tabs) => host.api('/v1/mirror', 'POST', { bot, tabs }, { human: true }) });
  await push();
  assert.deepEqual((await host.api('/v1/mirror/continued', 'GET', undefined, { human: true })).data, { bots: {} }, 'nothing has moved while the Mac is up');
  const late = createMirrorPusher({ collect: async () => new Map([['bot-h', macTabs]]), push: (bot, tabs) => host.api('/v1/mirror', 'POST', { bot, tabs }, { human: true }) });

  // The lid closes: the Mac stops pushing and the router restores for the bot.
  const restored = await host.api('/v1/restore', 'POST', { bot: 'bot-h' }, { bot: 'bot-h' });
  assert.equal(restored.status, 200);
  const vmTab = restored.data.map['mac-h'];
  assert.ok(vmTab, 'the in-flight Mac tab reopened on the VM');
  assert.equal(restored.data.verification['mac-h'], 'ready');
  const cookieCall = host.stub.calls.find((c) => c.method === 'Network.setCookies');
  assert.equal(cookieCall.params.cookies[0].value, 'crm-session', 'the sign-in came along');
  assert.ok(host.stub.calls.indexOf(cookieCall) < host.stub.calls.findIndex((c) => c.method === 'Page.navigate' && c.params.url === 'https://crm.example/deal/7'), 'before the page loaded');
  assert.ok(host.stub.calls.some((c) => c.method === 'Runtime.evaluate' && c.params.expression.includes('half typed') && c.params.expression.includes('"y":300')), 'draft and scroll restored');
  const snap = await host.api(`/v1/tabs/${vmTab}/snapshot`, 'GET', undefined, { bot: 'bot-h' });
  assert.equal(snap.status, 200, 'the agent keeps working on the VM');
  assert.equal(snap.data.tab.controller, 'agent');

  // The Mac wakes: the app learns which tabs continued, the agent token cannot.
  await late(); // a push in flight at sleep that lands on wake
  assert.equal((await host.api('/v1/mirror/continued', 'GET', undefined, { bot: 'bot-h' })).status, 403);
  const continued = (await host.api('/v1/mirror/continued', 'GET', undefined, { human: true })).data.bots;
  assert.deepEqual(continued, { 'bot-h': { 'mac-h': vmTab } });
  const macTab = { id: 'mac-h', controller: 'agent', botId: 'bot-h' };
  const record = continuedOnVm(macTab, continued['bot-h']['mac-h']);
  Object.assign(macTab, { controller: 'human', handoff: record });
  assert.throws(() => requireAgentClaim(macTab, Date.now(), { autoTakeover: true }), new RegExp(`handoff_source: this task moved to the vps tab ${vmTab}`), 'an agent on the old Mac id is sent to the VM tab');
  // The retired tab leaves the mirror, so a later lid close cannot replay it.
  macTabs = [];
  await push();
  assert.deepEqual((await host.api('/v1/mirror/continued', 'GET', undefined, { human: true })).data, { bots: {} });

  // Move back: the app holds the VM tab, then checkpoints it with its cookies.
  host.stub.cookies = [{ name: 'sid', value: 'vm-session', domain: '.crm.example', path: '/', expires: -1, size: 1, httpOnly: true, secure: true, session: true, sameSite: 'Lax' },
    { name: 'tracker', value: 'x', domain: '.ads.example', path: '/', expires: -1, size: 1, httpOnly: false, secure: true, session: true }];
  assert.equal((await host.api(`/v1/tabs/${vmTab}/checkpoint`, 'POST', { includeCookies: true }, { human: true })).status, 409, 'the agent still holds it');
  assert.equal((await host.api(`/v1/tabs/${vmTab}/control`, 'POST', { controller: 'human' }, { human: true })).status, 200);
  const back = (await host.api(`/v1/tabs/${vmTab}/checkpoint`, 'POST', { includeDrafts: true, includeCookies: true }, { human: true })).data;
  assert.equal(back.url, 'https://crm.example/deal/7');
  assert.deepEqual(host.stub.calls.findLast((c) => c.method === 'Network.getCookies').params, { urls: ['https://crm.example/deal/7'] });
  assert.deepEqual(toElectronCookies(back.cookies, back.url).map((c) => [c.name, c.value, c.domain]), [['sid', 'vm-session', '.crm.example']], 'only the page’s own sign-in comes back');
  const asAgent = await host.api(`/v1/tabs/${vmTab}/checkpoint`, 'POST', { includeCookies: true }, { bot: 'bot-h' });
  assert.ok(asAgent.status >= 400 && !asAgent.data.cookies, 'agents never read cookies through a checkpoint');
  const plain = (await host.api(`/v1/tabs/${vmTab}/checkpoint`, 'POST', {}, { human: true })).data;
  assert.equal(plain.cookies, undefined, 'cookies only when asked');
});

test('Move to VM sets the page’s sign-in cookies before the first load, for the app only', async () => {
  const host = await startHost();
  const cookies = [toCdpCookie({ name: 'sid', value: 'moved', domain: 'mail.example', hostOnly: true, path: '/', secure: true, httpOnly: true, session: true, sameSite: 'strict' })];
  const opened = await host.api('/v1/tabs', 'POST', { url: 'https://mail.example/inbox', cookies }, { human: true });
  assert.equal(opened.status, 201);
  assert.equal(opened.data.signIns, 1);
  const set = host.stub.calls.findIndex((c) => c.method === 'Network.setCookies' && c.params.cookies[0].value === 'moved');
  assert.ok(set >= 0 && set < host.stub.calls.findIndex((c) => c.method === 'Page.navigate' && c.params.url === 'https://mail.example/inbox'));
  assert.equal(host.stub.calls[set].params.cookies[0].url, 'https://mail.example/', 'a host-only cookie stays host-only');
  const before = host.stub.calls.filter((c) => c.method === 'Network.setCookies').length;
  const agent = await host.api('/v1/tabs', 'POST', { url: 'https://mail.example/other', cookies }, { bot: 'bot-a' });
  assert.equal(agent.status, 201);
  assert.equal(agent.data.signIns, undefined);
  assert.equal(host.stub.calls.filter((c) => c.method === 'Network.setCookies').length, before, 'an agent cannot plant cookies');
});
