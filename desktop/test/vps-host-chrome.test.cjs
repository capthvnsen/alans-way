const { ip: fixtureTailnet } = require('./tailnet-fixture.cjs');
// Runs the real VPS browser host against a real headless Chromium to prove the
// agent URL barrier holds for redirects, userinfo, pop-ups, frames, workers and
// subresources. Skipped when no Chrome is found (set HERMES_TEST_CHROME).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { CDP, AGENT_BROWSER_FLAGS } = require('../src/cdp.cjs');
const { cachedSnapshot, snapshotExpression } = require('../src/browser-page.cjs');
const crypto = require('node:crypto');
// Test harness scripts that use timers or requests carry an approval, as a
// router-approved call would (see the app's commit check).
const { harnessApproval, bindApproval, bindHarnessApproval } = require('./approval-fixture.cjs');

function findChrome() {
  const home = os.homedir();
  const globs = (dir, rx) => { try { return fs.readdirSync(dir).filter((n) => rx.test(n)).map((n) => path.join(dir, n)); } catch { return []; } };
  const candidates = [
    process.env.HERMES_TEST_CHROME,
    ...globs(path.join(home, '.agent-browser', 'browsers'), /^chrome-/).map((d) => path.join(d, 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing')),
    ...globs(path.join(home, 'Library/Caches/ms-playwright'), /^chromium-\d+$/).flatMap((d) => globs(d, /^chrome-/).map((e) => path.join(e, 'Chromium.app/Contents/MacOS/Chromium'))),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ...['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].flatMap((n) => (process.env.PATH || '').split(path.delimiter).map((d) => path.join(d, n))),
  ];
  return candidates.find((file) => file && fs.existsSync(file));
}
const chrome = findChrome();
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

let dir, profile, browser, host, site, secret, pa, pb, hits, marks, connection, stderr = '', cdpPort;
const api = async (route, method = 'GET', body, epoch) => {
  await bindHarnessApproval(body, async () => (await api(route.replace(/\/actions$/, '/snapshot'))).data);
  return fetch(connection.url + route, {
    method,
    headers: { Authorization: `Bearer ${connection.token}`, 'X-Hermes-Bot': 'chrome-bot', 'X-Control-Epoch': String(epoch ?? ''), 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }).then(async (r) => ({ status: r.status, data: await r.json() }));
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// Host bookkeeping (blocked stamps, reaping, attaches) lands asynchronously;
// await the condition instead of trusting a fixed sleep on a busy runner.
const until = async (fn, ms = 15000) => {
  for (const deadline = Date.now() + ms; ;) {
    const value = await fn();
    if (value || Date.now() > deadline) return value;
    await wait(100);
  }
};
const call = (conn, appToken) => (route, method = 'GET', body, { bot = 'chrome-bot', human = false, epoch } = {}) =>
  fetch(conn.url + route, {
    method,
    headers: {
      Authorization: `Bearer ${human ? appToken : conn.token}`,
      'X-Hermes-Bot': bot,
      'X-Hermes-Human': human ? '1' : '0',
      'X-Control-Epoch': String(epoch ?? ''),
      'Content-Type': 'application/json',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }).then(async (r) => ({ status: r.status, data: await r.json() }));
const extraHosts = [];
// Child processes publish their endpoints through files; a loaded runner can
// take tens of seconds to get there, so wait long and fail on an early exit.
async function ready(file, child, stderrOf = () => '') {
  for (const deadline = Date.now() + 60000; !fs.existsSync(file);) {
    assert.equal(child.exitCode, null, `${path.basename(file)}: process exited early: ${stderrOf()}`);
    assert.ok(Date.now() < deadline, `${path.basename(file)} never appeared: ${stderrOf()}`);
    await wait(100);
  }
}
async function spawnHost(env) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-vps-reap-'));
  const data = path.join(d, 'data');
  fs.mkdirSync(data);
  const probe = http.createServer();
  const port = await new Promise((r) => { probe.listen(0, '127.0.0.1', () => { const n = probe.address().port; probe.close(() => r(n)); }); });
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ cdpUrl: `http://127.0.0.1:${cdpPort}`, port }));
  const hostEnv = { ...process.env, HERMES_VPS_BROWSER_DATA: data, ...env };
  delete hostEnv.HERMES_WORKSPACE_ALLOW_LOOPBACK;
  const child = spawn(process.execPath, [path.join(__dirname, '../scripts/vps-browser-host.cjs'), 'serve'], {
    env: hostEnv,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const rec = { child, dir: d, stderr: '' };
  child.stderr.on('data', (c) => { rec.stderr += c; });
  extraHosts.push(rec);
  await ready(path.join(data, 'connection.json'), child, () => rec.stderr);
  rec.api = call(
    JSON.parse(fs.readFileSync(path.join(data, 'connection.json'))),
    JSON.parse(fs.readFileSync(path.join(data, 'app-token.json'))).token,
  );
  return rec;
}

before(async () => {
  if (!chrome) return;
  hits = [];
  secret = http.createServer((req, res) => { hits.push(req.method + ' ' + req.url); res.setHeader('content-type', 'text/html'); res.end('SECRET'); });
  secret.on('upgrade', (req, socket) => { hits.push('UPGRADE ' + req.url); socket.destroy(); });
  pb = await listen(secret);
  const T = `http://127.0.0.1:${pb}/secret`;
  const page = (html) => (res) => { res.setHeader('content-type', 'text/html'); res.end(html); };
  const routes = {
    '/redir': (res) => { res.writeHead(302, { Location: T + '?redir' }); res.end(); },
    '/redir-cred': (res) => { res.writeHead(302, { Location: `http://u:p@127.0.0.1:${pb}/secret?cred` }); res.end(); },
    '/redir-dec': (res) => { res.writeHead(302, { Location: `http://2130706433:${pb}/secret?dec` }); res.end(); },
    // Each page marks the fixture server once its attempts are issued, so the
    // test awaits real progress instead of a fixed sleep. A mark request is
    // answered after every request the page issued before it.
    '/sub': page(`<script>fetch('${T}?fetch',{mode:'no-cors'}).catch(()=>{});var x=new XMLHttpRequest();x.open('GET','${T}?xhr');x.send();new Image().src='${T}?img';try{new WebSocket('ws://127.0.0.1:${pb}/ws')}catch(e){}navigator.sendBeacon('${T}?beacon','x');fetch('/mark?sub',{mode:'no-cors'}).catch(()=>{})</script>sub`),
    '/iframe': page(`<iframe src="${T}?iframe"></iframe><script>fetch('/mark?iframe',{mode:'no-cors'}).catch(()=>{})</script>`),
    '/form': page(`<form id=f method=post action="${T}?form"><input name=a value=1></form><script>f.submit()</script>`),
    '/worker.js': (res) => { res.setHeader('content-type', 'application/javascript'); res.end(`fetch('${T}?worker',{mode:'no-cors'}).then(function(){},function(){fetch('/mark?worker',{mode:'no-cors'}).catch(function(){})})`); },
    '/worker': page(`<script>new Worker('/worker.js')</script>worker`),
    '/pop': page(`<script>setTimeout(()=>{window.open("${T}?pop");fetch('/mark?pop',{mode:'no-cors'}).catch(()=>{})},300)</script>pop`),
    '/pop-userinfo': page(`<script>setTimeout(()=>{window.open("http://u:p@127.0.0.1:${pb}/secret?popcred");fetch('/mark?pop-userinfo',{mode:'no-cors'}).catch(()=>{})},300)</script>pop`),
    '/reader': page('<button type="button" onclick="document.getElementById(\'result\').textContent=\'Details ready\'">Open details</button><p id="result"></p>'),
    '/list': page(`<title>Product grid</title><section id=grid tabindex=0>${Array.from({ length: 120 }, (_, i) => `<article><a href="/book/${i}"><span class=title>Book ${i}</span></a><span class=price>$${10 + i}</span></article>`).join('')}</section><button onclick="document.title='donated'">Donate</button><script>document.addEventListener('click',()=>document.title='clicked');document.addEventListener('input',()=>document.title='typed')</script>`),
    '/popup-reader': page('<main><h1>Vault</h1><button id=g>Reveal code</button><p>Codes open in a separate window.</p><label>Access code <input id=code></label> <button id=v>Verify</button><p id=o></p></main><script>g.onclick=()=>window.open(\'/popup-code\', \'_blank\');v.onclick=()=>o.textContent=code.value</script>'),
    '/popup-code': page('<main><h1>Your access code</h1><p>Code: <b>K123456</b></p></main>'),
    '/dropdown': page(`<title>fixture</title><form><label>Delivery <select multiple><option value="std" label="Standard delivery">Internal text</option><optgroup label="Priority" disabled><option value="exp" selected>Express</option></optgroup><option value="pickup" selected>Collect</option></select></label><button>Submit</button></form><label>Empty <select></select></label><label>Many <select>${Array.from({ length: 305 }, (_, i) => `<option value="${i}">${i === 0 ? 'x'.repeat(250) : 'Choice ' + i}</option>`).join('')}</select></label><script>document.querySelector('form').onsubmit=e=>{e.preventDefault();document.title='submitted'};document.addEventListener('change',()=>document.title='changed')</script>`),
    '/pop-blank': page(`<script>setTimeout(()=>{var w=window.open("about:blank");if(w)w.location="${T}?popblank";fetch('${T}?popblank-fetch',{mode:'no-cors'}).catch(()=>{});fetch('/mark?pop-blank',{mode:'no-cors'}).catch(()=>{})},300)</script>pop`),
    '/ok': page('<p id=ok>ok</p>' + '<img src="/i.png?1"><img src="/i.png?2"><img src="/i.png?3">'),
    '/white': page('<style>body{margin:0;min-height:5000px;background:white}</style>'),
    '/stripes': page('<style>body{margin:0}div{height:100px;overflow:hidden;font:16px monospace;background:#1258ba}div:nth-child(even){background:#f3b41c}</style>' + Array.from({ length: 50 }, (_, i) => `<div>Stripe ${i + 1}: ${'Visible page content. '.repeat(40)}</div>`).join('')),
    '/link': page('<a id=go href="/slow">go</a>'),
    '/slow': (res) => setTimeout(() => page('<h1>ARRIVED</h1>')(res), 800),
    '/hang': page('<p>READY</p><img src="/never">'),
    '/never': (res) => setTimeout(() => res.end(), 20000),
    '/alert': page(`<button id=b onclick="alert('hello there');document.title='after'">b</button>`),
    '/shadow': page(`<x-btn></x-btn><script>customElements.define('x-btn', class extends HTMLElement { connectedCallback() { const r = this.attachShadow({ mode: 'open' }); r.innerHTML = '<button>Shadow Go</button>'; r.querySelector('button').onclick = () => { document.title = 'shadow-clicked'; }; } });</script>`),
    '/confirm': page(`<button id=b onclick="document.title = confirm('Delete everything?') ? 'yes' : 'no'">b</button>`),
    '/captcha-order': page(`<form><div class="g-recaptcha"><iframe id="w" title="reCAPTCHA" width="304" height="78" style="position:fixed;left:20px;top:200px;border:0"></iframe><textarea name="g-recaptcha-response" style="display:none"></textarea></div><button id="po" type="submit">Place order</button></form><script>w.src='http://127.0.0.1:'+location.port+'/recaptcha/api2/anchor?k=x&size=normal'</script>`),
    '/captcha-form': page(`<form><div class="g-recaptcha"><iframe title="reCAPTCHA" width="304" height="78" src="/recaptcha/api2/anchor?k=x&size=normal"></iframe><textarea name="g-recaptcha-response" style="display:none"></textarea></div><button id=b type=button onclick="document.title='other'">Other</button></form>`),
    '/sorry/index': page(`<title>unusual traffic</title><form id="captcha-form" action="index" method="post"><div class="g-recaptcha"><iframe width="304" height="78" src="/recaptcha/api2/anchor?k=x&size=normal"></iframe></div></form><p>Our systems have detected unusual traffic from your computer network.</p>`),
    '/readonly': page(`<input id=d readonly value=x><script>d.addEventListener('keydown', (e) => { if (e.key === 'Enter') document.title = 'entered'; });</script>`),
    '/compact-rows': page(`<h1>Compare archive editions</h1>${Array.from({ length: 12 }, (_, i) => `<article><h2>Edition ${i + 1}</h2><p>$${12 + i}.00</p><p>Printed on recycled paper with a stitched binding and delivery within five business days.</p><button>Open edition</button></article>`).join('')}<nav><a href=/compact-rows>Browse archive editions, prices, binding details and delivery information</a></nav><nav><a href=/compact-rows>Browse archive editions, prices, binding details and delivery information</a></nav>`),
    '/i.png': (res) => { res.setHeader('content-type', 'image/png'); res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')); },
  };
  marks = new Set();
  site = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://x').pathname;
    if (pathname === '/mark') { marks.add(req.url.slice(6)); res.end('ok'); return; }
    (routes[pathname] || page('fixture'))(res);
  });
  pa = await listen(site);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-vps-chrome-'));
  profile = path.join(dir, 'profile');
  browser = spawn(chrome, [...AGENT_BROWSER_FLAGS, '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-sandbox',
    // A fresh macOS headless profile must not wait for the login keychain.
    ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
    '--host-resolver-rules=MAP test.example 127.0.0.1', 'about:blank'], { stdio: 'ignore' });
  const portFile = path.join(profile, 'DevToolsActivePort');
  await ready(portFile, browser);
  cdpPort = fs.readFileSync(portFile, 'utf8').split('\n')[0];
  // DevToolsActivePort appears when the port is bound, before Chrome answers
  // HTTP; the host's one-shot connect gives up after 3s and exits on a starved runner.
  for (const deadline = Date.now() + 60000;;) {
    if (await fetch(`http://127.0.0.1:${cdpPort}/json/version`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false)) break;
    assert.equal(browser.exitCode, null, 'Chrome exited before answering /json/version');
    assert.ok(Date.now() < deadline, 'Chrome never answered /json/version');
    await new Promise((r) => setTimeout(r, 100));
  }
  const data = path.join(dir, 'data');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ cdpUrl: `http://127.0.0.1:${cdpPort}`, port: await new Promise((r) => { const p = http.createServer(); p.listen(0, '127.0.0.1', () => { const n = p.address().port; p.close(() => r(n)); }); }) }));
  const env = { ...process.env, HERMES_VPS_BROWSER_DATA: data };
  delete env.HERMES_WORKSPACE_ALLOW_LOOPBACK;
  host = spawn(process.execPath, [path.join(__dirname, '../scripts/vps-browser-host.cjs'), 'serve'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  host.stderr.on('data', (c) => { stderr += c; });
  await ready(path.join(data, 'connection.json'), host, () => stderr);
  connection = JSON.parse(fs.readFileSync(path.join(data, 'connection.json')));
});
const exited = (child) => new Promise((resolve) => {
  if (!child || child.exitCode !== null || child.signalCode) return resolve();
  const force = setTimeout(() => child.kill('SIGKILL'), 3000);
  child.once('exit', () => { clearTimeout(force); resolve(); });
  child.kill();
});
after(async () => {
  site?.close();
  secret?.close();
  // Chrome keeps writing to its profile until it is gone, so wait for both exits.
  await Promise.all([exited(host), exited(browser), ...extraHosts.map((h) => exited(h.child))]);
  // Chrome's helper processes can outlive it on Linux; a leftover temp dir must not fail the run.
  for (const d of [dir, ...extraHosts.map((h) => h.dir)]) {
    if (d) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {} }
  }
});

test('read top ten product links and prices on a page with a commit control', { skip: !chrome, timeout: 30000 }, async () => {
  const { data: tab } = await api('/v1/tabs', 'POST', { url: `http://test.example:${pa}/list` });
  try {
    const route = `/v1/tabs/${tab.id}/actions`;
    const list = { selector: 'article', maxItems: 10, fields: { title: { type: 'text', selector: 'a' }, url: { type: 'href', selector: 'a' }, price: { type: 'text', selector: '.price' } } };
    const allowed = await api(route, 'POST', { action: 'eval', code: 'document.title', epoch: tab.epoch });
    assert.equal(allowed.status, 200, 'a script that only reads needs no approval here'); assert.equal(allowed.data.value, 'Product grid');
    const denied = await api(route, 'POST', { action: 'eval', code: 'document.title = "x"', epoch: tab.epoch });
    assert.equal(denied.status, 403); assert.match(denied.data.error, /commit_required: .*To only read the page, use the read action: a list field reads text, href, or an attribute such as class/);
    const styled = await api(route, 'POST', { action: 'read', selector: '#grid', list: { selector: 'article', maxItems: 2, fields: { kind: { type: 'attr', attr: 'class', selector: '.price' } } }, epoch: tab.epoch });
    assert.deepEqual(styled.data.items, [{ kind: 'price' }, { kind: 'price' }]);
    const first = await api(route, 'POST', { action: 'read', selector: '#grid', list, epoch: tab.epoch });
    assert.equal(first.status, 200);
    assert.equal(first.data.items?.length, 10);
    assert.deepEqual(first.data.items[9], { title: 'Book 9', url: `http://test.example:${pa}/book/9`, price: '$19' });
    assert.equal(first.data.truncated, true);
    const snap = (await api(`/v1/tabs/${tab.id}/snapshot`)).data;
    assert.equal(snap.title, 'Product grid');
    const ref = snap.elements.find(el => el.name === 'Book 0').ref;
    const batch = await api(route, 'POST', { action: 'batch', epoch: tab.epoch, steps: [{ action: 'read', ref, list: { selector: '.title', fields: { title: { type: 'text' } } } }] });
    assert.deepEqual(batch.data.results[0].items, [{ title: first.data.items[0].title }]);
    for (const selector of ['[', '.missing', 'article']) {
      const bad = await api(route, 'POST', { action: 'read', selector, list, epoch: tab.epoch });
      assert.ok(bad.status >= 400, `invalid or ambiguous container ${selector} must fail`);
    }
    const stale = await api(route, 'POST', { action: 'read', ref: 'e99999', list, epoch: tab.epoch });
    assert.ok(stale.status >= 400);
    const unchanged = (await api(`/v1/tabs/${tab.id}/snapshot`)).data;
    assert.equal(unchanged.title, 'Product grid');
  } finally { await api(`/v1/tabs/${tab.id}`, 'DELETE', undefined, tab.epoch); }
});

test('read a form dropdown without selecting, submitting, or using eval', { skip: !chrome, timeout: 30000 }, async () => {
  const { data: tab } = await api('/v1/tabs', 'POST', { url: `http://test.example:${pa}/dropdown` });
  try {
    const first = await api(`/v1/tabs/${tab.id}/snapshot`);
    assert.equal(first.status, 200);
    const select = first.data.elements.find(el => el.role === 'select' && /^Delivery/.test(el.name));
    assert.deepEqual(select.options, [
      { label: 'Standard delivery', value: 'std', selected: false },
      { label: 'Express', value: 'exp', selected: true, disabled: true },
      { label: 'Collect', value: 'pickup', selected: true },
    ]);
    assert.deepEqual(first.data.elements.find(el => /^Empty/.test(el.name)).options, []);
    const many = first.data.elements.find(el => /^Many/.test(el.name));
    assert.equal(many.options.length, 297); assert.equal(many.optionsTruncated, 8);
    assert.equal(many.options[0].label.length, 200);
    assert.equal(first.data.title, 'fixture', 'observation did not fire input or submit handlers');
    const cdp = await CDP.connect(`http://127.0.0.1:${cdpPort}`);
    try {
      const { targetInfos } = await cdp.send('Target.getTargets');
      const wc = await cdp.page(targetInfos.find(t => t.url.endsWith('/dropdown')).targetId);
      await wc.executeJavaScript(`document.querySelector('option').label = 'Economy delivery'`);
    } finally { cdp.socket.close(); }
    const next = await api(`/v1/tabs/${tab.id}/snapshot?since=${first.data.generation}`);
    assert.equal(next.data.unchanged, undefined, 'an option-only edit invalidates the snapshot fingerprint');
    assert.equal(next.data.elements.find(el => el.ref === select.ref).options[0].label, 'Economy delivery');
    const denied = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'eval', code: 'document.querySelector("select").options.length', epoch: tab.epoch });
    assert.equal(denied.status, 403); assert.match(denied.data.error, /commit_required/);
  } finally { await api(`/v1/tabs/${tab.id}`, 'DELETE', undefined, tab.epoch); }
});

for (let attempt = 0; attempt < 5; attempt++) test(`real Chromium: read a code from an agent-opened popup ${attempt}`, { skip: !chrome, timeout: 45000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://test.example:${pa}/popup-reader` })).data;
  let popup;
  try {
    await api(`/v1/tabs/${tab.id}/snapshot`);
    const clicked = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'click', name: 'Reveal code', epoch: tab.epoch });
    assert.equal(clicked.status, 200, JSON.stringify(clicked.data));
    popup = clicked.data.opened?.[0];
    assert.ok(popup, JSON.stringify(clicked.data));
    popup.id = popup.tabId;
    const code = await api(`/v1/tabs/${popup.id}/snapshot?maxElements=0`);
    assert.equal(code.status, 200, JSON.stringify(code.data) + '\n' + stderr);
    assert.match(code.data.text, /Code: K123456/);
  } finally {
    const cleanup = await CDP.connect(`http://127.0.0.1:${cdpPort}`);
    try {
      const owned = (await api('/v1/tabs')).data.tabs.filter(t => t.id === tab.id || t.id === popup?.id);
      for (const t of owned) await cleanup.send('Target.closeTarget', { targetId: t.targetId });
    } finally { cleanup.socket.close(); }
  }
});

test('a screenshot after a large scroll is not blank and the reply reports its position', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 30000 }, async () => {
  const white = (await api('/v1/tabs', 'POST', { url: `http://test.example:${pa}/white` })).data;
  const stripes = (await api('/v1/tabs', 'POST', { url: `http://test.example:${pa}/stripes` })).data;
  try {
    const blank = await api(`/v1/tabs/${white.id}/screenshot?format=png`);
    assert.equal(blank.status, 200);
    const scrolled = await api(`/v1/tabs/${stripes.id}/actions`, 'POST', { action: 'scroll', y: 4584, epoch: stripes.epoch });
    assert.equal(scrolled.status, 200, JSON.stringify(scrolled.data));
    const { scroll } = scrolled.data;
    assert.ok(scroll.y > 2000, 'the wheel is not silently clamped to 2000px');
    assert.deepEqual(scroll, { x: 0, y: Math.min(4584, scroll.maxY), maxY: scroll.maxY, atEnd: scroll.maxY <= 4584 });
    assert.equal((await api(`/v1/tabs/${stripes.id}/actions`, 'POST', { action: 'eval', code: 'scrollY', epoch: stripes.epoch })).data.value, scroll.y);
    const shot = await api(`/v1/tabs/${stripes.id}/screenshot?format=png`);
    assert.equal(shot.status, 200);
    const png = Buffer.from(shot.data.base64, 'base64');
    const whitePng = Buffer.from(blank.data.base64, 'base64');
    assert.deepEqual(png.subarray(16, 24), whitePng.subarray(16, 24), 'both PNGs have the same dimensions');
    const bytes = png.length;
    const blankBytes = whitePng.length;
    assert.ok(bytes > 4 * blankBytes, `striped screenshot (${bytes} bytes) should exceed 4 times white (${blankBytes} bytes)`);
  } finally {
    for (const tab of [white, stripes]) await api(`/v1/tabs/${tab.id}`, 'DELETE', undefined, tab.epoch);
  }
});

test('real Chromium: recover a missed target, read its effect, and keep the reader across same-document reads', { skip: !chrome, timeout: 30000 }, async () => {
  const opened = await api('/v1/tabs', 'POST', { url: `http://test.example:${pa}/reader` });
  const tab = opened.data;
  try {
    const missed = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'click', selector: '#old-control', epoch: tab.epoch });
    assert.equal(missed.status, 400);
    assert.match(missed.data.error, /Candidates: e\d+ "Open details"/);
    const ref = /Candidates: (e\d+)/.exec(missed.data.error)[1];
    const acted = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'click', ref, epoch: tab.epoch });
    assert.equal(acted.status, 200, JSON.stringify(acted.data));
    assert.match(acted.data.effect.text, /Details ready/);
    const reader = 'window[Symbol.for("hw.snapshotReader")]';
    const installed = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'eval', code: `Object.getOwnPropertyDescriptor(window, Symbol.for("hw.snapshotReader")).enumerable`, epoch: tab.epoch, approval: harnessApproval(tab) });
    assert.equal(installed.data.value, false);
    const snap = await api(`/v1/tabs/${tab.id}/snapshot`);
    assert.match(snap.data.text, /Details ready/);
    // Lose the cached context, then verify the next ordinary read refills it.
    const cdp = await CDP.connect(`http://127.0.0.1:${cdpPort}`);
    try {
      const { targetInfos } = await cdp.send('Target.getTargets');
      const target = targetInfos.find(t => t.url === `http://test.example:${pa}/reader`);
      const wc = await cdp.page(target.targetId);
      await wc.executeJavaScript(`delete ${reader}`);
      assert.match((await api(`/v1/tabs/${tab.id}/snapshot`)).data.text, /Details ready/);
      assert.equal(await wc.executeJavaScript(`typeof ${reader}.read`), 'function');
      const priorRef = Number(ref.slice(1));
      await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'navigate', url: `http://test.example:${pa}/reader?next`, epoch: tab.epoch });
      const next = await api(`/v1/tabs/${tab.id}/snapshot`);
      assert.ok(next.data.elements.every(el => Number(el.ref.slice(1)) > priorRef));
    } finally { cdp.socket.close(); }
  } finally { await api(`/v1/tabs/${tab.id}`, 'DELETE', undefined, tab.epoch); }
});

test('real Chromium: warm reads send less source and return the same page', { skip: !chrome, timeout: 30000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://test.example:${pa}/reader?measure` })).data;
  const cdp = await CDP.connect(`http://127.0.0.1:${cdpPort}`);
  try {
    const { targetInfos } = await cdp.send('Target.getTargets');
    const wc = await cdp.page(targetInfos.find(t => t.url.endsWith('/reader?measure')).targetId);
    const opts = { maxChars: 2000, seed: 100 };
    await wc.executeJavaScript(snapshotExpression(opts));
    const baseline = [], cached = [];
    let baselineBytes = 0, cachedBytes = 0;
    for (let i = 0; i < 20; i++) {
      const code = snapshotExpression(opts), start = performance.now();
      const old = await wc.executeJavaScript(code);
      baseline.push(performance.now() - start); baselineBytes += Buffer.byteLength(code);
      const nextStart = performance.now();
      const current = await cachedSnapshot(code => { cachedBytes += Buffer.byteLength(code); return wc.executeJavaScript(code); }, opts);
      cached.push(performance.now() - nextStart);
      assert.deepEqual(current, old);
    }
    assert.ok(cachedBytes < baselineBytes / 10);
    const quantile = (list, q) => [...list].sort((a, b) => a - b)[Math.ceil(list.length * q) - 1];
    console.log(JSON.stringify({ readerMeasurement: { reads: 20, baselineBytes, cachedBytes, baselineMs: { p50: quantile(baseline, .5), p95: quantile(baseline, .95) }, cachedMs: { p50: quantile(cached, .5), p95: quantile(cached, .95) } } }));
  } finally { cdp.socket.close(); await api(`/v1/tabs/${tab.id}`, 'DELETE', undefined, tab.epoch); }
});

test('real Chromium: compact repeated prose while preserving every control and price', { skip: !chrome, timeout: 30000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://test.example:${pa}/compact-rows` })).data;
  try {
    const controls = (await api(`/v1/tabs/${tab.id}/snapshot?maxChars=0`)).data;
    const snapshot = (await api(`/v1/tabs/${tab.id}/snapshot?maxChars=20000`)).data;
    assert.equal(snapshot.text.split('Printed on recycled paper').length - 1, 1);
    assert.equal(snapshot.text.split('Browse archive editions, prices').length - 1, 1);
    assert.equal(snapshot.text.split('Open edition').length - 1, 12, 'short repeated labels keep their row placement');
    assert.deepEqual(snapshot.elements, controls.elements, 'names, refs, row context and approval targets survive compaction');
    assert.equal(snapshot.elements.length, 14);
    for (let i = 0; i < 12; i++) {
      assert.match(snapshot.text, new RegExp('Edition ' + (i + 1) + '\\n\\$' + (12 + i) + '\\.00'));
      assert.ok(snapshot.elements[i].approvalTarget);
      assert.ok(snapshot.elements[i].row.startsWith('Edition ' + (i + 1) + '$'));
    }
    const read = (await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'read', maxChars: 20000, epoch: tab.epoch })).data;
    assert.equal(read.text.split('Printed on recycled paper').length - 1, 12, 'explicit text reads preserve multiplicity');
  } finally { await api(`/v1/tabs/${tab.id}`, 'DELETE', undefined, tab.epoch); }
});

test('real Chromium: crop a scrolled page and preserve the image coordinate origin', { skip: !chrome, timeout: 30000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://test.example:${pa}/stripes` })).data;
  try {
    await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'scroll', y: 1500, epoch: tab.epoch });
    const full = await api(`/v1/tabs/${tab.id}/screenshot?format=png`);
    const crop = { x: 20, y: 30, width: 200, height: 120 };
    const shot = await api(`/v1/tabs/${tab.id}/screenshot?format=png&maxWidth=100&crop=${encodeURIComponent(JSON.stringify(crop))}`);
    assert.equal(shot.status, 200, JSON.stringify(shot.data));
    assert.deepEqual(shot.data.crop, crop);
    assert.deepEqual(shot.data.viewport, full.data.viewport);
    const png = Buffer.from(shot.data.base64, 'base64');
    assert.equal(png.readUInt32BE(16), 100);
    assert.equal(png.readUInt32BE(20), 60);
    assert.ok(png.length < Buffer.from(full.data.base64, 'base64').length);
    console.log(JSON.stringify({ screenshotMeasurement: { fullBytes: Buffer.from(full.data.base64, 'base64').length, croppedBytes: png.length, crop, imageWidth: 100, imageHeight: 60 } }));
    const cdp = await CDP.connect(`http://127.0.0.1:${cdpPort}`);
    try {
      const { targetInfos } = await cdp.send('Target.getTargets');
      const wc = await cdp.page(targetInfos.find(t => t.url.endsWith('/stripes')).targetId);
      await wc.command('Emulation.setDeviceMetricsOverride', { width: 756, height: 413, deviceScaleFactor: 2, mobile: false });
      const retina = await api(`/v1/tabs/${tab.id}/screenshot?format=png&maxWidth=100&crop=${encodeURIComponent(JSON.stringify(crop))}`);
      const retinaPng = Buffer.from(retina.data.base64, 'base64');
      assert.equal(retinaPng.readUInt32BE(16), 100);
      assert.equal(retinaPng.readUInt32BE(20), 60);
      assert.deepEqual(retina.data.crop, crop);
    } finally { cdp.socket.close(); }
    const invalid = await api(`/v1/tabs/${tab.id}/screenshot?crop=${encodeURIComponent('{"x":0,"y":0,"width":99999,"height":1}')}`);
    assert.equal(invalid.status, 400);
  } finally { await api(`/v1/tabs/${tab.id}`, 'DELETE', undefined, tab.epoch); }
});

test('real Chromium: an agent page cannot reach loopback or metadata by redirect, pop-up, frame, form, worker or subresource', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 }, async () => {
  // A denied navigation makes the open reply an error but leaves the tab
  // stamped, so each case is matched by the blocked url it was caught on.
  const openCase = (name) => api('/v1/tabs', 'POST', { url: `http://test.example:${pa}/${name}` }).then((r) => r.data);
  const seenBlockedUrl = (frag, ms) => until(async () =>
    (await api('/v1/tabs')).data.tabs.some((t) => t.blocked && String(t.blocked.url).includes(frag)), ms);
  // Cases are serial so the tab cap cannot retire one before it is checked. A
  // page-side mark proves every in-page attempt was issued and answered (the
  // mark's own request is handled after every request the page made earlier).
  for (const [name, frag] of [['redir', '?redir'], ['redir-cred', '?cred'], ['redir-dec', '?dec'], ['form', '?form']]) {
    await openCase(name);
    assert.ok(await seenBlockedUrl(frag), `${name} was never sent back\n${stderr}`);
  }
  for (const name of ['sub', 'iframe', 'worker']) {
    await openCase(name);
    assert.ok(await until(() => marks.has(name)), `${name} never reported its attempts\n${stderr}`);
  }
  // window.open without user activation may be eaten by Chrome itself; the
  // mark still proves the call ran, and any popup the host did see stamps a
  // tab, which is given a bounded window to arrive.
  for (const [name, frag] of [['pop', '?pop'], ['pop-userinfo', '?popcred']]) {
    await openCase(name);
    assert.ok(await until(() => marks.has(name)), `${name} never reported its popup attempt\n${stderr}`);
    await seenBlockedUrl(frag, 2500);
  }
  await openCase('pop-blank');
  assert.ok(await until(() => marks.has('pop-blank')), `pop-blank never reported its attempt\n${stderr}`);
  await seenBlockedUrl('popblank', 2500);
  // A leaked request lands within a hop of being continued; drain a short
  // straggler window so nothing hides behind the awaits.
  for (let i = 0; i < 6 && hits.every((h) => h.startsWith('UPGRADE ')); i++) await wait(50);
  // WebSocket handshakes are invisible to the Fetch domain: a documented gap, so only they may arrive.
  const reached = hits.filter((h) => !h.startsWith('UPGRADE '));
  assert.deepEqual(reached, [], `loopback server was reached: ${reached.join(', ')}\n${stderr}`);
  const tabs = (await api('/v1/tabs')).data.tabs;
  assert.ok(tabs.some((t) => t.blocked), 'at least one tab reports why it was stopped');
  assert.ok(tabs.every((t) => !/127\.0\.0\.1/.test(t.url)), 'no agent tab rests on a loopback page');
  for (const tab of tabs) await api(`/v1/tabs/${tab.id}`, 'DELETE', undefined, tab.epoch);

  const ok = (await api('/v1/tabs', 'POST', { url: `http://test.example:${pa}/ok` })).data;
  // open answers once the page is readable, so wait for its load event before counting images.
  const loadedImages = await api(`/v1/tabs/${ok.id}/actions`, 'POST', { action: 'eval', code: "new Promise((r) => document.readyState === 'complete' ? r() : addEventListener('load', r)).then(() => [...document.images].filter((i) => i.complete && i.naturalWidth).length)", epoch: ok.epoch, approval: harnessApproval(ok) });
  assert.equal(loadedImages.data.value, 3, 'ordinary subresources still load through the filter');
  const viaEval = await api(`/v1/tabs/${ok.id}/actions`, 'POST', { action: 'eval', code: `location.href='http://u@127.0.0.1:${pb}/secret?eval';1`, epoch: ok.epoch, approval: harnessApproval(ok) });
  assert.equal(viaEval.status, 200);
  assert.ok(await seenBlockedUrl('?eval'), 'script navigation was not blocked');
  assert.ok(await until(async () => {
    const state = await api(`/v1/tabs/${ok.id}/actions`, 'POST', { action: 'eval', code: "location.href === 'about:blank' && document.readyState === 'complete'", epoch: ok.epoch });
    return state.status === 200 && state.data.value === true;
  }), 'blocked navigation never settled on about:blank');
  // The probe's own request passes through the same Fetch check that stopped
  // the navigation, so its rejection is the awaited proof the guard ran.
  const probe = await api(`/v1/tabs/${ok.id}/actions`, 'POST', { action: 'eval', code: `fetch('http://127.0.0.1:${pb}/secret?eval-probe',{mode:'no-cors'}).then(function(){return 'reached'},function(){return 'denied'})`, epoch: ok.epoch, approval: harnessApproval(ok) });
  assert.equal(probe.data && probe.data.value, 'denied', `the request guard did not stop the probe: ${JSON.stringify(probe.data)}`);
  assert.deepEqual(hits.filter((h) => !h.startsWith('UPGRADE ')), [], 'script navigation is stopped too');
});

test('real Chromium: opening past a bot\'s tab cap closes its least recently used agent tabs and reports them', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 }, async () => {
  const h = await spawnHost({ ALANS_WAY_VM_MAX_TABS: '2' });
  const ha = h.api;
  const open = (opts) => ha('/v1/tabs', 'POST', { url: `http://test.example:${pa}/ok` }, { bot: 'cap-bot', ...opts });
  // A tab created straight on the browser (as if opened over VNC) is not the
  // host's to close.
  const direct = await CDP.connect(`http://127.0.0.1:${cdpPort}`);
  const foreign = (await direct.send('Target.createTarget', { url: 'about:blank' })).targetId;
  try {
    const t1 = (await open()).data;
    const second = await open();
    assert.equal(second.data.closedTabs, undefined, 'nothing is closed while under the cap');
    const t2 = second.data;
    const third = await open();
    assert.deepEqual(third.data.closedTabs, [{ tabId: t1.id, url: t1.url }], 'the coldest tab is reported and closed');
    assert.equal((await ha(`/v1/tabs/${t1.id}/snapshot`, 'GET', undefined, { bot: 'cap-bot' })).status, 404);
    const stale = await ha(`/v1/tabs/${t1.id}/actions`, 'POST', { action: 'eval', code: '1', epoch: t1.epoch }, { bot: 'cap-bot' });
    assert.equal(stale.status, 404);
    assert.equal(stale.data.error, 'VPS tab not found.');
    const t3 = third.data;
    // Touching t2 makes it more recently used than t3, so t3 is the next to go.
    assert.equal((await ha(`/v1/tabs/${t2.id}/snapshot`, 'GET', undefined, { bot: 'cap-bot' })).status, 200);
    const fourth = await open();
    assert.deepEqual((fourth.data.closedTabs || []).map((t) => t.tabId), [t3.id], 'LRU order, not age order');
    const t4 = fourth.data;
    // A human-controlled tab of the same bot is never a reaping candidate.
    const mine = (await ha('/v1/tabs', 'POST', { url: `http://test.example:${pa}/ok` }, { bot: 'cap-bot', human: true })).data;
    assert.equal(mine.controller, 'human');
    const fifth = await open();
    assert.deepEqual((fifth.data.closedTabs || []).map((t) => t.tabId), [t2.id]);
    const listed = (await ha('/v1/tabs', 'GET', undefined, { bot: 'cap-bot' })).data.tabs.map((t) => t.id).sort();
    assert.deepEqual(listed, [t4.id, fifth.data.id, mine.id].sort(), 'the two freshest plus the human tab remain');
    const targets = (await direct.send('Target.getTargets')).targetInfos.map((t) => t.targetId);
    assert.ok(targets.includes(foreign), 'a tab the host never opened is untouched');
    assert.equal((await ha(`/v1/tabs/${mine.id}`, 'GET', undefined, { human: true })).status, 200, 'the human tab survives too');
  } finally {
    direct.socket.close();
  }
});

test('real Chromium: agent tabs idle past the limit are closed lazily on the bot\'s next open', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 }, async () => {
  // The limit is wide next to a slow open: lastUsedAt is stamped when an open
  // finishes, so the two sequential opens must not age a fresh tab past it.
  const idleMs = 3000;
  const h = await spawnHost({ ALANS_WAY_VM_MAX_TABS: '9', ALANS_WAY_VM_TAB_IDLE_MINUTES: '0.05' });
  const ha = h.api;
  const open = () => ha('/v1/tabs', 'POST', { url: `http://test.example:${pa}/ok` }, { bot: 'idle-bot' });
  const i1 = (await open()).data;
  const i2 = (await open()).data;
  const i3 = (await open()).data;
  // The reaper reads the same persisted lastUsedAt stamps the test waits on,
  // so idleness is awaited as a condition rather than guessed with a sleep.
  const idleAge = (id) => {
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(h.dir, 'data', 'tabs.json'), 'utf8'));
      const t = saved.find((s) => s.id === id);
      return t ? Date.now() - (t.lastUsedAt || 0) : 0;
    } catch { return 0; }
  };
  for (const closed of i3.closedTabs || []) assert.ok(idleAge(closed.tabId) > idleMs, `only idle tabs may be reaped, not ${closed.tabId}`);
  for (let i = 0; i < 300 && !(idleAge(i1.id) > idleMs && idleAge(i2.id) > idleMs); i++) await wait(100);
  assert.ok(idleAge(i1.id) > idleMs && idleAge(i2.id) > idleMs, 'the first two tabs never went idle');
  assert.equal((await ha(`/v1/tabs/${i3.id}/snapshot`, 'GET', undefined, { bot: 'idle-bot' })).status, 200, 'a snapshot counts as use');
  const reaped = await open();
  assert.deepEqual((reaped.data.closedTabs || []).map((t) => t.tabId).sort(), [i1.id, i2.id].sort(), 'both idle tabs close on the next open');
  assert.equal((await ha(`/v1/tabs/${i3.id}`, 'GET', undefined, { bot: 'idle-bot' })).status, 200, 'the refreshed tab survives');
  const gone = await ha(`/v1/tabs/${i2.id}/actions`, 'POST', { action: 'eval', code: '1', epoch: i2.epoch }, { bot: 'idle-bot' });
  assert.equal(gone.status, 404);
  assert.equal(gone.data.error, 'VPS tab not found.');
});

test('real Chromium: a tab mid-action is never reaped', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 30000 }, async () => {
  const h = await spawnHost({ ALANS_WAY_VM_MAX_TABS: '2' });
  const ha = h.api;
  const open = () => ha('/v1/tabs', 'POST', { url: `http://test.example:${pa}/ok` }, { bot: 'busy-bot' });
  const busy = (await open()).data;
  const pending = ha(`/v1/tabs/${busy.id}/actions`, 'POST', { action: 'wait', text: 'never-appears-xyzzy', timeout: 2500, epoch: busy.epoch }, { bot: 'busy-bot' });
  // The reaper consults pendingActions, which /v1/status reports as busy, so
  // await the flag instead of guessing when the request has been picked up.
  const busySeen = await until(() => ha('/v1/status').then((r) => r.data.busy === true));
  assert.ok(busySeen, 'the wait action never registered as in-flight');
  const other = (await open()).data;
  const third = await open();
  assert.deepEqual((third.data.closedTabs || []).map((t) => t.tabId), [other.id], 'only the idle sibling is reaped');
  assert.equal((await ha(`/v1/tabs/${busy.id}`, 'GET', undefined, { bot: 'busy-bot' })).status, 200, 'the busy tab survives');
  assert.equal((await pending).status, 408, 'its pending wait still resolves normally');
});

test('real Chromium: a human takeover seals a VM tab to bot claims until the human hands it back', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 30000 }, async () => {
  const h = await spawnHost({ HERMES_OVERSEER_BOT_IDS: 'overseer-1' });
  const ha = h.api;
  const tab = (await ha('/v1/tabs', 'POST', { url: `http://test.example:${pa}/ok` }, { bot: 'own-bot' })).data;
  assert.equal(tab.controller, 'agent');
  const taken = await ha(`/v1/tabs/${tab.id}/control`, 'POST', { controller: 'human' }, { human: true });
  assert.equal(taken.status, 200);
  assert.equal(taken.data.controller, 'human');
  for (const bot of ['own-bot', 'overseer-1']) {
    const claim = await ha(`/v1/tabs/${tab.id}/control`, 'POST', { controller: 'agent' }, { bot });
    assert.equal(claim.status, 409, `${bot} must not reclaim a human-held tab`);
    assert.match(claim.data.error, /human_has_control/);
  }
  // The takeover awaits persist(), so the seal is already on disk.
  const saved = JSON.parse(fs.readFileSync(path.join(h.dir, 'data', 'tabs.json'))).find((t) => t.id === tab.id);
  assert.equal(saved.humanLock, true, 'the seal survives a broker restart');
  const back = await ha(`/v1/tabs/${tab.id}/control`, 'POST', { controller: 'agent' }, { human: true });
  assert.equal(back.status, 200);
  assert.equal(back.data.controller, 'agent');
  const act = await ha(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'eval', code: '1', epoch: back.data.epoch }, { bot: 'own-bot' });
  assert.equal(act.status, 200, 'the owner acts again once the human hands the tab over');
});

test('real Chromium: the default cap is six agent tabs per bot', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 }, async () => {
  const opened = [];
  for (let i = 0; i < 6; i++) opened.push((await api('/v1/tabs', 'POST', { url: `http://test.example:${pa}/ok` })).data);
  const seventh = await api('/v1/tabs', 'POST', { url: `http://test.example:${pa}/ok` });
  assert.deepEqual((seventh.data.closedTabs || []).map((t) => t.tabId), [opened[0].id], 'the seventh open retires the first tab');
  const listed = (await api('/v1/tabs')).data.tabs.map((t) => t.id);
  for (const t of [...opened.slice(1), seventh.data]) assert.ok(listed.includes(t.id), `${t.id} still open`);
});

const skipNoChrome = !chrome && 'no Chrome found (set HERMES_TEST_CHROME)';
const act = (tab, body) => api(`/v1/tabs/${tab.id}/actions`, 'POST', { epoch: tab.epoch, ...body });
const title = async (tab) => (await act(tab, { action: 'eval', code: 'document.title' })).data.value;

test('real Chromium: a link click answers with the page it opened', { skip: skipNoChrome, timeout: 30000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://test.example:${pa}/link` })).data;
  const clicked = await act(tab, { action: 'click', selector: '#go' });
  assert.equal(clicked.status, 200, JSON.stringify(clicked.data));
  assert.equal(clicked.data.effect.navigated, true);
  assert.match(clicked.data.effect.url, /\/slow$/);
  assert.match(clicked.data.effect.text, /ARRIVED/);
});

test('real Chromium: open returns once the page is readable, not when every subresource finishes', { skip: skipNoChrome, timeout: 30000 }, async () => {
  const started = Date.now();
  const opened = await api('/v1/tabs', 'POST', { url: `http://test.example:${pa}/hang` });
  assert.equal(opened.status, 201, JSON.stringify(opened.data));
  assert.ok(Date.now() - started < 4000, `open took ${Date.now() - started}ms`);
  assert.match(String((await act(opened.data, { action: 'read', maxChars: 200 })).data.text), /READY/);
});

test('real Chromium: an alert is accepted and reported instead of wedging the tab', { skip: skipNoChrome, timeout: 30000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://test.example:${pa}/alert` })).data;
  const started = Date.now();
  const clicked = await act(tab, { action: 'click', selector: '#b' });
  assert.equal(clicked.status, 200, JSON.stringify(clicked.data));
  assert.ok(Date.now() - started < 5000, `click took ${Date.now() - started}ms`);
  assert.match(JSON.stringify(clicked.data), /hello there/);
  assert.equal(await title(tab), 'after');
});

test('real Chromium: a control inside an open shadow root is clickable by its ref', { skip: skipNoChrome, timeout: 30000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://test.example:${pa}/shadow` })).data;
  const snap = (await api(`/v1/tabs/${tab.id}/snapshot`)).data;
  const button = snap.elements.find((e) => /Shadow Go/.test(e.name));
  assert.ok(button, JSON.stringify(snap.elements));
  const clicked = await act(tab, { action: 'click', ref: button.ref });
  assert.equal(clicked.status, 200, JSON.stringify(clicked.data));
  assert.equal(await title(tab), 'shadow-clicked');
});

test('real Chromium: Enter reaches a read-only input', { skip: skipNoChrome, timeout: 30000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://test.example:${pa}/readonly` })).data;
  const pressed = await act(tab, { action: 'press', key: 'Enter', selector: '#d' });
  assert.equal(pressed.status, 200, JSON.stringify(pressed.data));
  assert.equal(await title(tab), 'entered');
});

test('real Chromium: a custom element that hosts its own shadow root is clickable by selector', { skip: skipNoChrome, timeout: 30000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://test.example:${pa}/shadow` })).data;
  const clicked = await act(tab, { action: 'click', selector: 'x-btn' });
  assert.equal(clicked.status, 200, JSON.stringify(clicked.data));
  assert.equal(await title(tab), 'shadow-clicked');
});

test('real Chromium: a confirm is dismissed, never approved on the agent\'s behalf', { skip: skipNoChrome, timeout: 30000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://test.example:${pa}/confirm` })).data;
  const clicked = await act(tab, { action: 'click', selector: '#b' });
  assert.equal(clicked.status, 200, JSON.stringify(clicked.data));
  assert.deepEqual(clicked.data.dialogs.map((d) => [d.type, d.message, d.accepted]), [['confirm', 'Delete everything?', false]]);
  assert.equal(await title(tab), 'no');
});

test('real Chromium: input aimed at a CAPTCHA on a page with a commit control is the person\'s, not an approval\'s', { skip: skipNoChrome, timeout: 30000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://test.example:${pa}/captcha-order` })).data;
  for (const [body, what] of [
    [{ action: 'cdp', method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: 60, y: 230, button: 'left', clickCount: 1 } }, 'raw DevTools input'],
    [{ action: 'click', x: 60, y: 230 }, 'a click by position'],
    [{ action: 'click', selector: '#w' }, 'a click on the widget frame'],
  ]) {
    const reply = await act(tab, body);
    assert.equal(reply.status, 409, `${what}: ${JSON.stringify(reply.data)}`);
    assert.match(reply.data.error, /^challenge_present/, what);
  }
  const order = await act(tab, { action: 'click', name: 'Place order' });
  assert.equal(order.status, 403, JSON.stringify(order.data));
  assert.match(order.data.error, /^commit_required: "Place order"/);
});

test('real Chromium: a CAPTCHA on a VM tab is refused to the bot, handed to the person with the viewer, and handed back once it clears', { skip: skipNoChrome, timeout: 60000 }, async () => {
  const h = await spawnHost({ ALANS_WAY_VIEWER_URL: `http://${fixtureTailnet}:6080/vnc.html?autoconnect=1&password=hunter2` });
  const ha = (route, method, body, opts) => h.api(route, method, body, { bot: 'own-bot', ...opts });
  let tab = (await ha('/v1/tabs', 'POST', { url: `http://test.example:${pa}/captcha-form` })).data;
  const snap = await ha(`/v1/tabs/${tab.id}/snapshot`);
  assert.deepEqual(snap.data.challenge, { kind: 'recaptcha', blocking: false }, 'a widget in a form is reported, not handed over');
  assert.equal(snap.data.tab.controller, 'agent');
  const widget = await ha(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'click', selector: 'iframe', epoch: tab.epoch });
  assert.equal(widget.status, 409);
  assert.match(widget.data.error, /^challenge_present: .*reason "captcha"/);
  // Page script could click the widget itself, so it is refused while one is on the page.
  const script = await ha(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'eval', code: `document.querySelector('iframe').getBoundingClientRect().top`, epoch: tab.epoch });
  assert.equal(script.status, 409); assert.equal(script.data.code, 'challenge_present');
  // Raw CDP is held to read-only methods while the widget is there.
  for (const [method, params] of [['Runtime.evaluate', { expression: '1' }], ['Runtime.callFunctionOn', { functionDeclaration: 'function () {}' }], ['Page.setDocumentContent', { frameId: 'x', html: '<script>parent.document.title = "written"</script>' }], ['DOM.setOuterHTML', { nodeId: 1, outerHTML: '<p></p>' }]]) {
    const refused = await ha(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'cdp', method, params, epoch: tab.epoch });
    assert.equal(refused.status, 409, method); assert.equal(refused.data.code, 'challenge_present', method);
  }
  assert.equal((await ha(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'cdp', method: 'DOM.getDocument', params: {}, epoch: tab.epoch })).status, 200, 'reads still work');
  const viewerCdp = await CDP.connect(`http://127.0.0.1:${cdpPort}`);
  const box = await (await viewerCdp.page(tab.targetId)).executeJavaScript(`(() => { const r = document.querySelector('iframe').getBoundingClientRect(); return { x: r.left + 20, y: r.top + 20 }; })()`);
  const raw = await ha(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'cdp', method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', ...box, button: 'left', clickCount: 1 }, epoch: tab.epoch });
  assert.equal(raw.status, 409, 'raw input on the widget is refused too');
  assert.match(raw.data.error, /^challenge_present/);
  const touch = await ha(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'cdp', method: 'Input.dispatchTouchEvent', params: { type: 'touchStart', touchPoints: [box] }, epoch: tab.epoch });
  assert.equal(touch.status, 409, 'a raw touch on the widget is refused too');
  const typed = await ha(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'type', selector: 'iframe', text: 'x', epoch: tab.epoch });
  assert.match(typed.data.error, /^challenge_present/);
  const other = await ha(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'click', selector: '#b', epoch: tab.epoch });
  assert.equal(other.status, 200, JSON.stringify(other.data));

  // A whole-page check is handed over at once, with the viewer and no secrets.
  const gated = await ha(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'navigate', url: `http://test.example:${pa}/sorry/index`, epoch: tab.epoch });
  assert.equal(gated.status, 200, JSON.stringify(gated.data));
  assert.deepEqual(gated.data.challenge, { kind: 'google_sorry', blocking: true });
  assert.equal(gated.data.tab.controller, 'human');
  assert.equal(gated.data.tab.handback.state, 'awaiting_human');
  assert.equal(gated.data.tab.handback.reason, 'captcha');
  assert.match(gated.data.tab.handback.note, /Google "unusual traffic" check on test\.example/);
  assert.equal(gated.data.tab.handback.viewerUrl, `http://${fixtureTailnet}:6080/vnc.html?autoconnect=1`);
  assert.equal(JSON.stringify(gated.data).includes('hunter2'), false);
  const claim = await ha(`/v1/tabs/${tab.id}/control`, 'POST', { controller: 'agent' });
  assert.equal(claim.status, 409);
  assert.match(claim.data.error, /^awaiting_human/);
  assert.equal((await ha(`/v1/tabs/${tab.id}/snapshot`)).status, 409);

  // The person solves it in the viewer and the page moves on; the tab comes back.
  try { await (await viewerCdp.page(gated.data.tab.targetId)).executeJavaScript(`location.href = '/ok'`); } finally { viewerCdp.socket.close(); }
  const back = await until(async () => { const t = (await ha(`/v1/tabs/${tab.id}`)).data; return t.controller === 'agent' && t; }, 20000);
  assert.ok(back, 'the tab returned to the bot');
  assert.equal(back.handback.state, 'human_returned');
  assert.equal(back.handback.resumed, 'auto');
  assert.ok(back.epoch > gated.data.tab.epoch, 'the give-back moves the epoch on');
  const stale = await ha(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'read', epoch: gated.data.tab.epoch });
  assert.match(stale.data.error, /^human_returned/);
  const cleared = await ha(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'eval', code: '1 + 1', epoch: back.epoch });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.data)); assert.equal(cleared.data.value, 2, 'page script works again once the check is gone');

  // A second challenge from the same site within ten minutes: back off.
  const again = await ha(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'navigate', url: `http://test.example:${pa}/sorry/index?again`, epoch: back.epoch });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.challenge.backOff, true);
  assert.match(again.data.challenge.advice, /Stop retrying it and use another source/);
});
