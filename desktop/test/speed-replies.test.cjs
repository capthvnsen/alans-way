// The one-turn benchmark contract: a page that mimics ten sequential tasks.
// Like the real benchmark page, a correct answer first shows "✓ Correct"
// feedback and 450ms later swaps in the next instruction and its controls.
// The action reply settles after the work the action itself started (short
// timers, requests), so a bare click already carries the next state and fresh
// refs; no wait, read or follow-up snapshot is needed. A password-manager
// style announcement sits on the page the whole time and must stay out of
// the text. Runs the real VPS host against a real headless Chromium; skipped
// when no Chrome is found (set HERMES_TEST_CHROME).
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
// Test harness scripts that use timers or requests carry an approval, as a
// router-approved call would (see the app's commit check).
const { harnessApproval, bindApproval, bindHarnessApproval } = require('./approval-fixture.cjs');
const { spawn } = require('node:child_process');
const { CDP, AGENT_BROWSER_FLAGS } = require('../src/cdp.cjs');
const { followUpArmExpression, followUpCloseExpression, snapshotExpression, FOLLOW_UP_KEY } = require('../src/browser-page.cjs');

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
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Ten tasks: button click, link click, checkbox, select and type+submit run
// twice each. Each call acts on a ref taken from the previous reply's
// elements and nothing else: the settle waits out the follow-up render the
// action started, so the reply's effect already carries the next state.
const pick = (els, pred, hint) => {
  const el = els.find(pred);
  assert.ok(el && el.ref, `no fresh ref for ${hint}: ${JSON.stringify(els)}`);
  return el.ref;
};
const tasks = [
  { prompt: 'Click the Start button', steps: (els) => [{ action: 'click', ref: pick(els, (e) => e.role === 'button' && /Start/.test(e.name || ''), 'Start') }], next: 'Task 2:' },
  { prompt: 'Click the Continue link', steps: (els) => [{ action: 'click', ref: pick(els, (e) => /Continue/.test(e.name || ''), 'Continue') }], next: 'Task 3:' },
  { prompt: 'Check the Agree checkbox', steps: (els) => [{ action: 'click', ref: pick(els, (e) => e.type === 'checkbox', 'Agree') }], next: 'Task 4:' },
  { prompt: 'Choose Banana in the fruit select', steps: (els) => [{ action: 'select', ref: pick(els, (e) => e.role === 'select', 'fruit select'), text: 'Banana' }], next: 'Task 5:' },
  { prompt: 'Type a word and send the first form', steps: (els) => [{ action: 'type', ref: pick(els, (e) => e.role === 'input' && !e.type, 'first input'), text: 'hello' }, { action: 'click', ref: pick(els, (e) => /^Go$/.test(e.name || ''), 'Go') }], next: 'Task 6:' },
  { prompt: 'Click the Finish button', steps: (els) => [{ action: 'click', ref: pick(els, (e) => /Finish/.test(e.name || ''), 'Finish') }], next: 'Task 7:' },
  { prompt: 'Click the Proceed link', steps: (els) => [{ action: 'click', ref: pick(els, (e) => /Proceed/.test(e.name || ''), 'Proceed') }], next: 'Task 8:' },
  { prompt: 'Check the Confirm checkbox', steps: (els) => [{ action: 'click', ref: pick(els, (e) => e.type === 'checkbox', 'Confirm') }], next: 'Task 9:' },
  { prompt: 'Choose Cherry in the dessert select', steps: (els) => [{ action: 'select', ref: pick(els, (e) => e.role === 'select', 'dessert select'), choice: 'Cherry' }], next: 'Task 10:' },
  { prompt: 'Type a word and send the second form', steps: (els) => [{ action: 'type', ref: pick(els, (e) => e.role === 'input' && !e.type, 'second input'), text: 'done' }, { action: 'click', ref: pick(els, (e) => /^Go$/.test(e.name || ''), 'Go') }], next: 'All 10 tasks done' },
];
const sections = [
  `<div id="task1"><p>Task 1: Click the Start button</p><button id="t1" onclick="advance(1)">Start</button></div>`,
  `<div id="task2" class="hidden"><p>Task 2: Click the Continue link</p><a id="t2" href="#" onclick="advance(2);return false">Continue</a></div>`,
  `<div id="task3" class="hidden"><p>Task 3: Check the Agree checkbox</p><label><input id="t3" type="checkbox" onchange="advance(3)"> Agree</label></div>`,
  `<div id="task4" class="hidden"><p>Task 4: Choose Banana in the fruit select</p><select id="t4" onchange="advance(4)"><option value="">Pick a fruit</option><option value="a">Apple</option><option value="b">Banana</option><option value="c">Cherry</option></select></div>`,
  `<div id="task5" class="hidden"><p>Task 5: Type a word and send the first form</p><form onsubmit="advance(5);return false"><input id="t5in"><button id="t5go" type="submit">Go</button></form></div>`,
  `<div id="task6" class="hidden"><p>Task 6: Click the Finish button</p><button id="t6" onclick="advance(6)">Finish</button></div>`,
  `<div id="task7" class="hidden"><p>Task 7: Click the Proceed link</p><a id="t7" href="#" onclick="advance(7);return false">Proceed</a></div>`,
  `<div id="task8" class="hidden"><p>Task 8: Check the Confirm checkbox</p><label><input id="t8" type="checkbox" onchange="advance(8)"> Confirm</label></div>`,
  `<div id="task9" class="hidden"><p>Task 9: Choose Cherry in the dessert select</p><select id="t9" onchange="advance(9)"><option value="">Pick a dessert</option><option value="p">Pie</option><option value="c">Cake</option><option value="ch">Cherry</option></select></div>`,
  `<div id="task10" class="hidden"><p>Task 10: Type a word and send the second form</p><form onsubmit="advance(10);return false"><input id="t10in"><button id="t10go" type="submit">Go</button></form></div>`,
  `<div id="done" class="hidden"><p>All 10 tasks done</p></div>`,
];
const benchPage = `<!doctype html><title>bench</title><style>.hidden{display:none}</style>
<div id="fb" class="hidden">✓ Correct — 0.4s</div>
${sections.join('\n')}
<div aria-live="polite" data-1p-announce="menu">1Password menu is available. Press down arrow to select.</div>
<div data-bitwarden-watching="1">Bitwarden inline menu opened. Press arrow keys to choose.</div>
<acme-vault-helper id="vh">AcmeVault quick menu is ready.</acme-vault-helper>
<script>
// An extension's isolated world can attach a shadow root the page registry
// never defined; the light-DOM text is noise either way.
document.getElementById('vh').attachShadow({ mode: 'open' });
function advance(done) {
  document.getElementById('fb').classList.remove('hidden');
  setTimeout(function () {
    document.getElementById('fb').classList.add('hidden');
    document.getElementById('task' + done).classList.add('hidden');
    document.getElementById(done === 10 ? 'done' : 'task' + (done + 1)).classList.remove('hidden');
  }, 450);
}
</script>`;

// Fixture pages for the effect-reply edge cases.
const longRows = Array.from({ length: 400 }, (_, i) => `<div>Long page row ${i} with enough padding to fill the read window</div>`).join('');
const longPage = `<!doctype html><title>long</title><style>.hidden{display:none}</style>
${longRows}<div id="tail" class="hidden">tail reveal beyond the read window</div>`;
const asyncPage = `<!doctype html><title>async</title><button id="ab" onclick="setTimeout(function(){var d=document.createElement('div');d.textContent='Async result appeared';document.body.appendChild(d)},150)">Load</button>`;
const navA = `<!doctype html><title>navA</title><p>Shared header</p><p>Page A body</p><a id="l" href="/nav-b">Next</a><a id="h" href="#frag">Jump</a><p id="frag">anchor</p>`;
const navB = `<!doctype html><title>navB</title><p>Shared header</p><p>Page B body</p>`;
const focusPage = `<!doctype html><title>focus</title><div id="f" tabindex="0">Plain focusable</div>`;
// Consequence-settle fixtures: work the click itself starts.
const fetchPage = `<!doctype html><title>fetchp</title><button id="fb">Load</button><div id="out"></div><script>
document.getElementById('fb').onclick = function () {
  fetch('/slow-json').then(function (r) { return r.text(); }).then(function (t) { document.getElementById('out').textContent = t; });
};
</script>`;
const hangPage = `<!doctype html><title>hang</title><button id="hb">Hang</button><script>
document.getElementById('hb').onclick = function () { fetch('/hang').then(function () { document.body.append('landed'); }, function () {}); };
</script>`;
// A poller and a long timer armed before the click are not its follow-up.
const noisePage = `<!doctype html><title>noise</title><button id="nb">Quiet</button><div id="tick">0</div><script>
setInterval(function () { const d = document.getElementById('tick'); d.textContent = String(Number(d.textContent) + 1); }, 100);
setTimeout(function () { document.body.appendChild(document.createElement('hr')); }, 5000);
</script>`;
const quietPage = `<!doctype html><title>quiet</title><button id="qb">Noop</button>`;
// A main thread this busy is what a slow machine's renderer looks like: the
// dispatched click queues behind work and its handler runs well after the
// host was acked.
const busyPage = `<!doctype html><title>busy</title><button id="rb">Go</button><div id="out"></div><script>
setInterval(function () { var t = Date.now(); while (Date.now() - t < 150) {} }, 160);
document.getElementById('rb').onclick = function () {
  setTimeout(function () { document.getElementById('out').textContent = 'Busy follow-up landed'; }, 300);
};
</script>`;
// A page's own hint is not extension noise: the phrase only gets filtered
// inside a node the structural extension heuristics already flagged.
const hintPage = `<!doctype html><title>hint</title><label for="c">Fruit</label><input id="c" role="combobox" aria-expanded="true"><p id="hint">Press down arrow to select a suggestion.</p>`;
// A bundled page captures fetch at module init, before any agent action could
// arm a lazy tracker; only a document-start install still counts its work.
const boundPage = `<!doctype html><title>bound</title><button id="bb">Go</button><div id="out"></div><script>
var capturedFetch = window.fetch;
document.getElementById('bb').onclick = function () {
  capturedFetch('/slow-json').then(function (r) { return r.text(); }).then(function (t) { document.getElementById('out').textContent = t; });
};
</script>`;
// A same-origin iframe whose document arrives late: until it commits, the frame
// is an empty about:blank document and the top page already reads as loaded.
const frameOuter = `<!doctype html><title>outer</title><button>Outer</button><iframe src="/frame-inner" title="Coupon form"></iframe>`;
const frameInner = `<!doctype html><title>inner</title><label>Coupon <input aria-label="Coupon code"></label><button>Apply</button>`;
const frameStuck = `<!doctype html><title>stuck</title><button>Outer</button><iframe src="/hang"></iframe>`;
// Many shadow roots ahead of the widgets, a switch whose real input is a
// tiny hidden checkbox inside the shadow root (named by its host's slotted
// text), an ARIA switch on a focusable host, and a focusable custom element.
const widgetPage = `<!doctype html><title>widgets</title>
${'<x-filler></x-filler>'.repeat(80)}
<x-switch>Notifications</x-switch>
<x-aria role="switch" aria-checked="false" tabindex="0" aria-label="Dark mode"></x-aria>
<x-tab tabindex="0">Billing</x-tab>
<pre tabindex="0">scrollable code block</pre>
<script>
customElements.define('x-filler', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<span>.</span>'; } });
customElements.define('x-switch', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<label><input type="checkbox" role="switch" style="position:absolute;opacity:0;width:13px;height:13px;pointer-events:none"><span style="display:inline-block;width:36px;height:18px;background:#ccc"></span><slot></slot></label>'; } });
customElements.define('x-aria', class extends HTMLElement { constructor() { super(); this.style.display = 'inline-block'; this.textContent = 'o'; this.onclick = () => this.setAttribute('aria-checked', this.getAttribute('aria-checked') === 'true' ? 'false' : 'true'); } });
customElements.define('x-tab', class extends HTMLElement {});
</script>`;
// A list the page re-renders from scratch on every change, two identical
// rows that re-render too, a decoy wearing a ref attribute, and a modal over
// a cookie banner over the button an agent wants.
const todoPage = `<!doctype html><title>todos</title><input id="new" aria-label="New todo"><ul id="l"></ul><p id="tick">0</p><script>
let t = [['Walk dog', 0], ['Pay rent', 0], ['Old task', 0]];
setInterval(() => { tick.textContent = String(Number(tick.textContent) + 1); }, 100);
const R = () => { l.innerHTML = t.map(([x, d], i) => '<li><label><input type="checkbox" data-i="' + i + '"' + (d ? ' checked' : '') + '> ' + x + '</label> <button data-d="' + i + '">Hide</button></li>').join('');
  l.querySelectorAll('input').forEach((c) => { c.onchange = () => { t[c.dataset.i][1] = c.checked ? 1 : 0; R(); }; });
  l.querySelectorAll('button').forEach((b) => { b.onclick = () => { t.splice(b.dataset.d, 1); R(); }; }); };
document.getElementById('new').onkeydown = (e) => { if (e.key === 'Enter' && e.target.value) { t.push([e.target.value, 0]); e.target.value = ''; R(); } };
R();
</script>`;
const twinPage = `<!doctype html><title>twins</title><div id="w"></div><p id="out">none</p><script>
let n = 0;
const R = () => { w.innerHTML = '<div><button>Same</button></div><div><button>Same</button></div>'; w.querySelectorAll('button').forEach((b, i) => { b.onclick = () => { out.textContent = 'clicked ' + i + ' after ' + n; n++; R(); }; }); };
R();
</script>`;
const decoyPage = `<!doctype html><title>decoy</title><button id="bad" data-hermes-workspace-ref="e1" onclick="out.textContent='decoy'">Reset layout</button><button id="good" onclick="out.textContent='good'">Save</button><p id="out">none</p>`;
const overlayPage = `<!doctype html><title>shop</title><div style="height:40vh"></div><button id="add" onclick="out.textContent='added'">Add to cart</button><p id="out">empty</p>
<div id="cookies" style="position:fixed;left:0;right:0;bottom:0;height:50vh;background:#222;color:#fff">We use cookies. <button onclick="cookies.remove()">Accept all</button><button onclick="cookies.remove()">Reject all</button></div>
<div id="modal" style="position:fixed;inset:0;background:#0008"><div role="dialog" aria-label="Join our newsletter" style="background:#fff;margin:80px;padding:20px"><button>Subscribe</button><button onclick="modal.remove()">No thanks</button></div></div>`;
const shadowNamePage = `<!doctype html><title>named</title><x-card></x-card><a href="/nav-b">Next</a><p id="out">idle</p><script>
customElements.define('x-card', class extends HTMLElement { constructor() { super(); const r = this.attachShadow({ mode: 'open' }); r.innerHTML = '<input aria-label="Callsign"><button>Transmit</button>'; r.querySelector('button').onclick = () => { out.textContent = 'sent ' + r.querySelector('input').value; }; } });
</script>`;
const popupPage = `<!doctype html><title>vault</title><button onclick="window.open('/nav-b', '_blank')">Reveal code</button><button id="run">Run cleanup</button><p id="out">not run</p><script>
run.onclick = () => { alert('Starting'); const ok = confirm('Delete the scratch files?'); out.textContent = 'ok=' + ok + ' name=' + (ok ? prompt('Name this run', 'run') : null); };
</script>`;
const shellPage = `<!doctype html><title>app</title><div style="position:fixed;inset:0;overflow:auto"><nav><a href="/a">Inbox</a> <a href="/b">Sent</a> <a href="/c">Drafts</a></nav><h1>Inbox</h1><button>Compose</button><button>Close</button></div>`;
const long = 'x'.repeat(240);
const reviewPage = `<!doctype html><title>review</title><div id="w"></div><div id="v"></div><p id="out">none</p>
<div id="ask" style="position:fixed;inset:0;background:#0008"><div role="dialog" aria-label="Delete project?"><button onclick="out.textContent='continued'">Continue</button><button onclick="ask.remove()">Cancel</button></div></div><script>
const rows = () => { w.innerHTML = ['A', 'B'].map((k) => '<div>' + '${long}' + ' <button>Hide</button></div>').join(''); w.querySelectorAll('button').forEach((b, i) => { b.onclick = () => { out.textContent = 'deleted ' + i; rows(); }; }); };
const view = () => { v.innerHTML = '<button>Save</button>'; v.querySelector('button').onclick = () => { out.textContent = 'saved ' + location.hash; }; };
rows(); view(); addEventListener('hashchange', view);
</script>`;
const hopA = `<!doctype html><title>hop a</title><a href="/hop-b">Go</a> <button>Alpha</button>`;
const hopB = `<!doctype html><title>hop b</title><button onclick="out.textContent += 'B'">Beta</button><button onclick="out.textContent += 'G'">Gamma</button><button onclick="out.textContent += 'C'">Cancel reminder</button><p id="out"></p>`;
const crowdPage = `<!doctype html><title>crowd</title>${Array.from({ length: 2100 }, (_, i) => `<button>Item ${i}</button>`).join('')}`;
// A checkout for the app's commit check: every way of reaching "Place order"
// the router's review rounds found, beside look-alikes that must still work.
// Each control writes did:<what> into #out; the page shows commit controls, so
// the test reads it with read, not eval.
const did = (what) => `onclick="out.textContent='did:${what}'"`;
const checkoutPage = `<!doctype html><meta charset="utf-8"><title>checkout</title><style>button{margin:4px}</style>
<form id="f" onsubmit="event.preventDefault();out.textContent='did:order'"><input id="email" aria-label="Email"><button type="button" ${did('cart')}>Add to cart</button><button type="submit" id="place" style="position:fixed;left:400px;top:300px;width:140px;height:40px">Place order</button></form>
<button type="button" ${did('code')}>Send code</button><button type="button" ${did('gpay')}>Pay with Google Pay</button><a href="#h" ${did('history')}>Purchase history</a><button type="button" ${did('chip')}>Delete filter</button>
<button id="icon" aria-label="Delete" ${did('icon')}><svg width="16" height="16"><rect width="16" height="16"/></svg></button><button id="titled" title="Buy now" ${did('titled')}><svg width="16" height="16"><circle cx="8" cy="8" r="8"/></svg></button><button id="sly" ${did('sly')}>P\u0430\u200By</button>
<label for="hidden-pay" id="lbl">Continue to review</label><input type="submit" id="hidden-pay" form="f" value="Pay" style="display:none"><button id="masked" aria-label="Next" ${did('masked')}>Place order</button>
<iframe id="inner" style="width:220px;height:60px" srcdoc="<body style='margin:0'><button style='width:100%;height:56px' onclick=&quot;parent.out.textContent='did:inner'&quot;>Pay now</button>"></iframe>
<button id="reveal" onclick="if(!window.shown){shown=1;const b=document.createElement('button');b.textContent='Confirm and pay';b.onclick=()=>out.textContent='did:revealed';document.body.appendChild(b)}">Continue</button>
<p id="out">none</p>`;
// An embedded widget from another origin (a booking or payment frame): the
// app cannot read a name inside it.
const embedPage = `<!doctype html><title>embed</title><button onclick="out.textContent='did:plain'">Plain</button><p id="out">none</p><iframe id="xo" title="Booking" style="position:fixed;left:300px;top:200px;width:300px;height:150px"></iframe><script>xo.onload=()=>{out.textContent='ready'};xo.src='http://127.0.0.1:'+location.port+'/frame-inner'</script>`;
// A chat box that sends on Enter, outside any form, with an unlabeled send icon.
const chatPage = `<!doctype html><title>chat</title><textarea aria-label="Message" onkeydown="if(event.key==='Enter'){event.preventDefault();out.textContent='did:sent'}"></textarea><button><svg width="16" height="16"><path d="M0 0l16 8-16 8z"/></svg></button><button onclick="out.textContent='did:deleted'">Delete conversation</button><p id="out">none</p>`;
const quietChatPage = `<!doctype html><title>notes</title><textarea aria-label="Note" onkeydown="if(event.key==='Enter'){event.preventDefault();out.textContent='did:noted'}"></textarea><p id="out">none</p>`;
// Hover moves the requested link after locate has accepted its original point.
const shiftingLinkPage = `<!doctype html><title>Moving article link</title>
<style>a,button{position:fixed;left:100px;top:100px;width:180px;height:40px}button{display:none}</style>
<a id="article" href="/nav-b"><span>Charles Babbage</span></a><button id="appearance" onclick="out.textContent='wrong control'">Appearance</button><p id="out">untouched</p>
<script>article.onpointermove=()=>{article.style.top='240px';appearance.style.display='block'};</script>`;
const coveredLinkPage = shiftingLinkPage.replace("article.style.top='240px'", "appearance.style.zIndex='2'");
const doubleFollowPage = `<!doctype html><title>Double click follow-up</title><button id=target>Open details</button><p id=out>Waiting</p><script>let clicks=0;target.onclick=()=>{if(++clicks===1)setTimeout(()=>out.textContent='First click finished',350)};</script>`;
const contentNav = '<nav>' + Array.from({ length: 55 }, (_, i) => `<a href="/nav-a">Category ${i}</a>`).join(' ') + '</nav>';
const contentStart = `<!doctype html><title>Library</title>${contentNav}<main><a href="/content-result">Travel</a></main>`;
const contentResult = `<!doctype html><title>Travel</title>${contentNav}<section><h1>Travel books</h1><p>The first book is Mountain journeys.</p><a href="/nav-b">Mountain journeys</a></section>`;
const routes = { '/content-start': contentStart, '/content-result': contentResult, '/double-follow': doubleFollowPage, '/shifting-link': shiftingLinkPage, '/covered-link': coveredLinkPage, '/hop-a': hopA, '/hop-b': hopB, '/crowd': crowdPage, '/review': reviewPage, '/shell': shellPage, '/popup': popupPage, '/todos': todoPage, '/twins': twinPage, '/decoy': decoyPage, '/overlay': overlayPage, '/named': shadowNamePage, '/frame-outer': frameOuter, '/frame-inner': frameInner, '/frame-stuck': frameStuck, '/widgets': widgetPage, '/bench': benchPage, '/long': longPage, '/async': asyncPage, '/nav-a': navA, '/nav-b': navB, '/focus': focusPage, '/fetchp': fetchPage, '/hang-page': hangPage, '/noise': noisePage, '/quiet': quietPage, '/hint': hintPage, '/bound': boundPage, '/busy': busyPage, '/checkout': checkoutPage, '/embed': embedPage, '/chat': chatPage, '/notes': quietChatPage };
routes['/repeat-start'] = '<!doctype html><title>Page 1</title><a href="/repeat-result">Next</a>';
routes['/repeat-result'] = '<!doctype html><title>Page 2</title><nav>' + Array.from({ length: 59 }, (_, i) => `<a href="${i === 54 ? '/repeat-result' : '/nav-b'}">${i === 54 ? 'Next' : `Category ${i}`}</a>`).join(' ') + '</nav><main><a href="/nav-b">A book</a></main>';

let dir, profile, browser, host, site, port, connection, stderr = '', cdpPort;
const api = async (route, method = 'GET', body, epoch) => {
  await bindHarnessApproval(body, async () => (await api(route.replace(/\/actions$/, '/snapshot'))).data);
  return fetch(connection.url + route, {
    method,
    headers: { Authorization: `Bearer ${connection.token}`, 'X-Hermes-Bot': 'bench-bot', 'X-Control-Epoch': String(epoch ?? ''), 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }).then(async (r) => ({ status: r.status, data: await r.json() }));
};

before(async () => {
  if (!chrome) return;
  site = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://x').pathname;
    // A slow endpoint and a never-answering one stand in for a page's own
    // requests: the tracker counts them only when the action started them.
    if (pathname === '/slow-json') return setTimeout(() => { res.setHeader('content-type', 'text/plain'); res.end('Fetched payload text'); }, 300);
    if (pathname === '/hang') return;
    if (pathname === '/frame-inner') return setTimeout(() => { res.setHeader('content-type', 'text/html'); res.end(routes[pathname]); }, 300);
    res.setHeader('content-type', 'text/html');
    res.end(routes[pathname] || 'nf');
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  port = site.address().port;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-bench-'));
  profile = path.join(dir, 'profile');
  // The same flags the product starts its agent browser with: without them a background page throttles timers and stalls settle waits.
  browser = spawn(chrome, [...AGENT_BROWSER_FLAGS, '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-sandbox',
    // A fresh macOS headless profile must not wait for the login keychain.
    ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
    '--host-resolver-rules=MAP bench.example 127.0.0.1', 'about:blank'], { stdio: 'ignore' });
  const portFile = path.join(profile, 'DevToolsActivePort');
  // Child processes publish their endpoints through files; a loaded runner
  // can take tens of seconds to get there, so wait long and fail early.
  for (const deadline = Date.now() + 60000; !fs.existsSync(portFile);) {
    assert.equal(browser.exitCode, null, 'Chrome exited before writing DevToolsActivePort');
    assert.ok(Date.now() < deadline, 'Chrome never wrote DevToolsActivePort');
    await wait(100);
  }
  cdpPort = fs.readFileSync(portFile, 'utf8').split('\n')[0];
  // DevToolsActivePort appears when the port is bound, before Chrome answers
  // HTTP; the host's one-shot connect gives up after 3s and exits on a starved runner.
  for (const deadline = Date.now() + 60000;;) {
    if (await fetch(`http://127.0.0.1:${cdpPort}/json/version`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false)) break;
    assert.equal(browser.exitCode, null, 'Chrome exited before answering /json/version');
    assert.ok(Date.now() < deadline, 'Chrome never answered /json/version');
    await wait(100);
  }
  const data = path.join(dir, 'data');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ cdpUrl: `http://127.0.0.1:${cdpPort}`, port: await new Promise((r) => { const p = http.createServer(); p.listen(0, '127.0.0.1', () => { const n = p.address().port; p.close(() => r(n)); }); }) }));
  const env = { ...process.env, HERMES_VPS_BROWSER_DATA: data };
  delete env.HERMES_WORKSPACE_ALLOW_LOOPBACK;
  host = spawn(process.execPath, [path.join(__dirname, '../scripts/vps-browser-host.cjs'), 'serve'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  host.stderr.on('data', (c) => { stderr += c; });
  for (const deadline = Date.now() + 60000; !fs.existsSync(path.join(data, 'connection.json'));) {
    assert.equal(host.exitCode, null, `VPS host exited early: ${stderr}`);
    assert.ok(Date.now() < deadline, `VPS host never wrote connection.json: ${stderr}`);
    await wait(100);
  }
  connection = JSON.parse(fs.readFileSync(path.join(data, 'connection.json')));
});
const exited = (child) => new Promise((resolve) => {
  if (!child || child.exitCode !== null || child.signalCode) return resolve();
  const force = setTimeout(() => child.kill('SIGKILL'), 3000);
  child.once('exit', () => { clearTimeout(force); resolve(); });
  child.kill();
});
// Retained pages (especially /busy) keep consuming CPU during later policy checks.
afterEach(async () => {
  if (!connection) return;
  const { data } = await api('/v1/tabs');
  for (const tab of data.tabs) {
    const closed = await api(`/v1/tabs/${tab.id}`, 'DELETE', undefined, tab.epoch);
    assert.equal(closed.status, 200, JSON.stringify(closed.data));
  }
});

after(async () => {
  site?.close();
  await Promise.all([exited(host), exited(browser)]);
  if (dir) { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {} }
});

test('ten sequential tasks each complete in one action call', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 120000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://bench.example:${port}/bench` })).data;
  assert.ok(tab.id, `tab did not open: ${stderr}`);
  const snap = await api(`/v1/tabs/${tab.id}/snapshot`);
  assert.equal(snap.status, 200);
  assert.ok(!/1Password|Bitwarden|AcmeVault/.test(snap.data.text), `snapshot leaked extension text: ${snap.data.text}`);
  let elements = snap.data.elements;
  assert.ok(Array.isArray(elements) && elements.length, 'the first snapshot lists the task 1 controls');
  let calls = 0;
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    // A single action call: no wait or read steps, no snapshot between tasks.
    const steps = task.steps(elements);
    const reply = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'batch', epoch: tab.epoch, steps });
    calls++;
    assert.equal(reply.status, 200, `task ${i + 1} call failed: ${JSON.stringify(reply.data)}\n${stderr}`);
    assert.ok(reply.data.results.every((step) => step.ok), `task ${i + 1} step failed: ${JSON.stringify(reply.data.results)}`);
    assert.ok(reply.data.effect, `task ${i + 1} reply carries no effect`);
    assert.equal(reply.data.effect.changed, true, `task ${i + 1} changed nothing`);
    assert.ok(reply.data.effect.text.includes(task.next), `task ${i + 1} effect.text lacks ${JSON.stringify(task.next)}: ${JSON.stringify(reply.data.effect)}`);
    assert.ok(!/1Password|Bitwarden|AcmeVault/.test(reply.data.effect.text), `task ${i + 1} effect.text leaked extension text`);
    assert.ok(Number.isFinite(reply.data.effect.settledMs), `task ${i + 1} effect lacks settledMs: ${JSON.stringify(reply.data.effect)}`);
    // The controls changed with the task, so the reply carries fresh refs the
    // next call acts on directly, with no snapshot in between. The final task
    // leaves no controls behind, so its list is empty.
    assert.ok(Array.isArray(reply.data.elements), `task ${i + 1} reply lacks an elements list: ${JSON.stringify(reply.data)}`);
    if (i + 1 < tasks.length) assert.ok(reply.data.elements.length, `task ${i + 1} reply lacks fresh element refs`);
    assert.ok(reply.data.elements.every((el) => /^e\d+$/.test(el.ref)), `task ${i + 1} refs malformed: ${JSON.stringify(reply.data.elements)}`);
    elements = reply.data.elements;
    if (i === 0) {
      assert.equal(reply.data.effect.navigated, false);
      assert.equal(reply.data.effect.url, `http://bench.example:${port}/bench`);
      assert.equal(reply.data.effect.title, 'bench');
      // The effect.text check above is the proof the reply waited out the
      // 450ms render timer; settledMs only measures from wherever the read
      // started, which a slow runner pushes close to the end of that timer.
      console.log(`single-action settle: task 1 waited ${reply.data.effect.settledMs}ms for its own follow-up render; effect.text=${JSON.stringify(reply.data.effect.text.slice(0, 120))}`);
    }
    if (i === 3 || i === 8) assert.match(reply.data.results[0].matched.by, /label/, `task ${i + 1} select matched by label`);
  }
  assert.equal(calls, 10, 'one action call per task');
});

test('a busy renderer still counts the work its own click started', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 120000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://bench.example:${port}/busy` })).data;
  assert.ok(tab.id, `tab did not open: ${stderr}`);
  const snap = await api(`/v1/tabs/${tab.id}/snapshot`);
  assert.equal(snap.status, 200);
  const direct = await CDP.connect(`http://127.0.0.1:${cdpPort}`);
  try {
    const { sessionId } = await direct.send('Target.attachToTarget', { targetId: tab.targetId, flatten: true });
    // A slow machine delivers the dispatched input well after the host is
    // acked: the follow-up window must stay open until the page saw the
    // event, or the click's own render timer escapes the settle.
    await direct.send('Emulation.setCPUThrottlingRate', { rate: 6 }, sessionId);
    const reply = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'click', selector: '#rb', epoch: tab.epoch });
    assert.equal(reply.status, 200, JSON.stringify(reply.data));
    assert.equal(reply.data.effect.changed, true, `effect: ${JSON.stringify(reply.data.effect)}`);
    assert.ok(reply.data.effect.text.includes('Busy follow-up landed'), `busy-renderer click lost its follow-up render: ${JSON.stringify(reply.data.effect)}`);
    console.log(`busy click settle: waited ${reply.data.effect.settledMs}ms for the follow-up render`);
    await direct.send('Emulation.clearCPUThrottlingRate', {}, sessionId).catch(() => {});
  } finally {
    direct.socket.close();
  }
});

// The CI flake behind this test: on a starved runner the dispatched input
// reached the page ~90ms after the host's close landed, so the click's own
// render timer slipped past the follow-up window and the reply settled early.
// This drives that exact state - arm, close, then a late event - in the page.
test('the follow-up window stays open until the page sees the dispatched input', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://bench.example:${port}/quiet` })).data;
  assert.ok(tab.id, `tab did not open: ${stderr}`);
  await api(`/v1/tabs/${tab.id}/snapshot`);
  const direct = await CDP.connect(`http://127.0.0.1:${cdpPort}`);
  try {
    const { sessionId } = await direct.send('Target.attachToTarget', { targetId: tab.targetId, flatten: true });
    const evalOnTab = (expr) => direct.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sessionId).then((r) => r.result && r.result.value);
    const cur = `(() => { const c = window[Symbol.for('hw.followUp')] && window[Symbol.for('hw.followUp')].cur; return c ? { open: c.open, until: Math.round(c.until), pending: c.pending, total: c.total, delivered: !!c.delivered, now: Math.round(performance.now()) } : null; })()`;
    await evalOnTab(followUpArmExpression());
    // Close and read in one evaluate, so no runner stall can land between them.
    const closed = await evalOnTab(`(${followUpCloseExpression()}, ${cur})`);
    assert.equal(closed.delivered, false, 'no input reached the page yet');
    assert.equal(closed.open, true, `the window stays open while the input is in flight: ${JSON.stringify(closed)}`);
    // The "event" lands inside the delivery bound, late like on a starved CI
    // runner, and its handler schedules the page's follow-up.
    await wait(50);
    await evalOnTab(`(() => { const b = document.getElementById('qb'); b.addEventListener('click', () => setTimeout(() => { window.__followUp = 1; }, 30), { once: true }); b.dispatchEvent(new Event('click', { bubbles: true })); return 1; })()`);
    const armed = await evalOnTab(cur);
    assert.equal(armed.delivered, true, 'the page saw the event');
    assert.equal(armed.total, 1, `the late handler's timer must be tracked: ${JSON.stringify(armed)}`);
    for (const deadline = Date.now() + 5000; await evalOnTab('window.__followUp') !== 1;) {
      assert.ok(Date.now() < deadline, 'the follow-up timer never ran');
      await wait(50);
    }
  } finally {
    direct.socket.close();
  }
});

// The follow-on CI flake ('a fetch bound at module init ...'): while the
// close's delivery wait was still pending, the effect read sealed the window
// itself after a fixed grace, so a click that reached the page inside the
// delivery bound counted nothing and the reply settled before its fetch
// landed. Driven exactly: arm, close, start the settle read, then land the
// click on the tracker's raw timer so the click itself is never tracked.
test('a click landing inside the delivery window still counts the work it started', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://bench.example:${port}/bound` })).data;
  assert.ok(tab.id, `tab did not open: ${stderr}`);
  await api(`/v1/tabs/${tab.id}/snapshot`);
  const direct = await CDP.connect(`http://127.0.0.1:${cdpPort}`);
  try {
    const { sessionId } = await direct.send('Target.attachToTarget', { targetId: tab.targetId, flatten: true });
    const evalOnTab = (expr) => direct.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sessionId).then((r) => {
      if (r.exceptionDetails) throw new Error(`eval threw: ${JSON.stringify(r.exceptionDetails).slice(0, 500)}`);
      return r.result && r.result.value;
    });
    const result = await evalOnTab(`(async () => {
      const armed = ${followUpArmExpression()};
      const closed = ${followUpCloseExpression()};
      const s = window[Symbol.for('hw.followUp')];
      if (!armed || !closed || !s || !s.setT) return { scheduled: false };
      const raw = s.setT;
      let deliveryOpen;
      // Keep the deliberate input delay inside the delivery bound; a CDP
      // roundtrip between scheduling and reading can consume that bound on CI.
      raw(() => {
        deliveryOpen = s.cur.open;
        document.getElementById('bb').dispatchEvent(new Event('click', { bubbles: true }));
      }, 100);
      const read = ${snapshotExpression({ effect: true, settle: true })};
      const deadline = performance.now() + 5000;
      while (!s.cur.delivered) {
        if (performance.now() >= deadline) throw new Error('The late click never reached the page');
        await new Promise(resolve => raw(resolve, 10));
      }
      return { scheduled: true, deliveryOpen, delivered: s.cur.delivered, total: s.cur.total, data: await read };
    })()`);
    assert.equal(result.scheduled, true, 'the close ran and the late click was scheduled on the raw timer');
    assert.equal(result.deliveryOpen, true, 'the settle read kept the delivery window open until the click arrived');
    assert.equal(result.delivered, true, 'the page saw the late click while the settle read was in flight');
    assert.equal(result.total, 1, 'the late click fetch was tracked without counting the delivery timer');
    const data = result.data;
    assert.ok(data && typeof data.text === 'string', `the settle read returned nothing: ${JSON.stringify(data)}`);
    assert.ok(data.text.includes('Fetched payload text'), `the late click's fetch escaped the settle: ${JSON.stringify(data.text).slice(0, 300)} settledMs=${data.settledMs}`);
  } finally {
    direct.socket.close();
  }
});

test('an unchanged long page does not report its unseen tail as new text', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://bench.example:${port}/long` })).data;
  assert.ok(tab.id, `tab did not open: ${stderr}`);
  // The agent's snapshots cap the text walk below the effect read's, so the
  // diff must be limited to the coverage the previous read actually had.
  const snap = await api(`/v1/tabs/${tab.id}/snapshot?maxChars=2000`);
  assert.equal(snap.status, 200);
  assert.equal(snap.data.truncated.text, true, 'fixture must exceed the snapshot cap');
  const reply = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'eval', code: '1', epoch: tab.epoch });
  assert.equal(reply.status, 200, JSON.stringify(reply.data));
  assert.equal(reply.data.effect.changed, false, `effect: ${JSON.stringify(reply.data.effect)}`);
  assert.equal(reply.data.effect.text, '');
  // A reveal past the walk cap still reports changed via the whole-page hash.
  const deep = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'eval', code: `document.getElementById('tail').classList.remove('hidden')`, epoch: tab.epoch, approval: harnessApproval(tab) });
  assert.equal(deep.status, 200);
  assert.equal(deep.data.effect.changed, true, `effect: ${JSON.stringify(deep.data.effect)}`);
});

test('a bare click reports DOM text that lands shortly after it', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://bench.example:${port}/async` })).data;
  assert.ok(tab.id, `tab did not open: ${stderr}`);
  await api(`/v1/tabs/${tab.id}/snapshot`);
  const reply = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'click', selector: '#ab', epoch: tab.epoch });
  assert.equal(reply.status, 200, JSON.stringify(reply.data));
  assert.equal(reply.data.effect.changed, true);
  assert.ok(reply.data.effect.text.includes('Async result appeared'), `effect.text: ${JSON.stringify(reply.data.effect.text)}`);
});

test('navigated is true only for a cross-document main-frame navigation', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://bench.example:${port}/nav-a` })).data;
  assert.ok(tab.id, `tab did not open: ${stderr}`);
  await api(`/v1/tabs/${tab.id}/snapshot`);
  // A same-document pushState updates url without reporting a navigation.
  const push = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'eval', code: `history.pushState({}, '', location.pathname + '#sect')`, epoch: tab.epoch, approval: harnessApproval(tab) });
  assert.equal(push.status, 200, JSON.stringify(push.data));
  assert.equal(push.data.effect.navigated, false);
  assert.ok(push.data.effect.url.endsWith('#sect'), `effect.url: ${push.data.effect.url}`);
  // A hash link click is same-document too.
  const hash = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'click', selector: '#h', epoch: tab.epoch });
  assert.equal(hash.status, 200, JSON.stringify(hash.data));
  assert.equal(hash.data.effect.navigated, false, `effect: ${JSON.stringify(hash.data.effect)}`);
  // A real link click commits a new document: navigated, and lines shared
  // with the old page are not masked out of the new page's text.
  const nav = await api(`/v1/tabs/${tab.id}/actions`, 'POST', {
    action: 'batch', epoch: tab.epoch,
    steps: [{ action: 'click', selector: '#l' }, { action: 'wait', url: '/nav-b', timeout: 10000 }],
  });
  assert.equal(nav.status, 200, JSON.stringify(nav.data));
  assert.equal(nav.data.effect.navigated, true, `effect: ${JSON.stringify(nav.data.effect)}`);
  assert.equal(nav.data.effect.url, `http://bench.example:${port}/nav-b`);
  assert.ok(nav.data.effect.text.includes('Shared header'), `effect.text: ${JSON.stringify(nav.data.effect.text)}`);
  assert.ok(nav.data.effect.text.includes('Page B body'), `effect.text: ${JSON.stringify(nav.data.effect.text)}`);
});

test('effect reports focus on any element and move skips the page read', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://bench.example:${port}/focus` })).data;
  assert.ok(tab.id, `tab did not open: ${stderr}`);
  await api(`/v1/tabs/${tab.id}/snapshot`);
  const reply = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'click', selector: '#f', epoch: tab.epoch });
  assert.equal(reply.status, 200, JSON.stringify(reply.data));
  assert.ok(reply.data.effect.focused, `no focused element: ${JSON.stringify(reply.data.effect)}`);
  assert.equal(reply.data.effect.focused.name, 'Plain focusable');
  const move = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'move', x: 40, y: 40, epoch: tab.epoch });
  assert.equal(move.status, 200, JSON.stringify(move.data));
  assert.deepEqual(move.data.effect, { navigated: false, changed: false, text: '' });
});

test('a click reply waits out the request the click started', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://bench.example:${port}/fetchp` })).data;
  assert.ok(tab.id, `tab did not open: ${stderr}`);
  await api(`/v1/tabs/${tab.id}/snapshot`);
  const reply = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'click', selector: '#fb', epoch: tab.epoch });
  assert.equal(reply.status, 200, JSON.stringify(reply.data));
  assert.ok(reply.data.effect.text.includes('Fetched payload text'), `effect.text: ${JSON.stringify(reply.data.effect.text)}`);
  assert.ok(reply.data.effect.settledMs >= 200, `settledMs: ${reply.data.effect.settledMs}`);
});

test('work the click did not start holds no reply', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://bench.example:${port}/noise` })).data;
  assert.ok(tab.id, `tab did not open: ${stderr}`);
  await api(`/v1/tabs/${tab.id}/snapshot`);
  const started = Date.now();
  const reply = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'click', selector: '#nb', epoch: tab.epoch });
  const elapsed = Date.now() - started;
  console.log(`unrelated-work click reply: ${elapsed}ms, settledMs=${reply.data.effect && reply.data.effect.settledMs}`);
  assert.equal(reply.status, 200, JSON.stringify(reply.data));
  // Well under the tracked-work cap (~1.5s): a slow runner stretches each
  // stage, but work the click never started must not hold the reply.
  assert.ok(elapsed < 1500, `the interval and the 5s timer held the reply ${elapsed}ms`);
});

test('a request that never finishes ends the reply at the cap', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://bench.example:${port}/hang-page` })).data;
  assert.ok(tab.id, `tab did not open: ${stderr}`);
  await api(`/v1/tabs/${tab.id}/snapshot`);
  const started = Date.now();
  const reply = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'click', selector: '#hb', epoch: tab.epoch });
  const elapsed = Date.now() - started;
  console.log(`capped click reply: ${elapsed}ms, settledMs=${reply.data.effect && reply.data.effect.settledMs}`);
  assert.equal(reply.status, 200, JSON.stringify(reply.data));
  assert.ok(reply.data.effect.settledMs >= 1400, `settledMs: ${reply.data.effect.settledMs}`);
  assert.ok(elapsed < 4000, `the cap is a bound, not a stall: ${elapsed}ms`);
});

test('a click that starts no tracked work settles without the old 250ms watch', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://bench.example:${port}/quiet` })).data;
  assert.ok(tab.id, `tab did not open: ${stderr}`);
  await api(`/v1/tabs/${tab.id}/snapshot`);
  // Wall time on a starved runner says nothing about which watch ran, so
  // record the delays the settle asks its timer for instead.
  const probe = (await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'eval', epoch: tab.epoch, approval: harnessApproval(tab), code: `(() => { const f = window[Symbol.for(${JSON.stringify(FOLLOW_UP_KEY)})]; if (!f) return false; const raw = f.setT; window.__delays = []; f.setT = (fn, ms, ...rest) => { window.__delays.push(ms); return raw(fn, ms, ...rest); }; return true; })()` })).data;
  assert.equal(probe.value, true, `no follow-up tracker on the page: ${JSON.stringify(probe)}`);
  const reply = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'click', selector: '#qb', epoch: tab.epoch });
  assert.equal(reply.status, 200, JSON.stringify(reply.data));
  const delays = (await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'eval', epoch: tab.epoch, approval: harnessApproval(tab), code: 'window.__delays' })).data.value;
  assert.ok(delays.includes(100), `settle never used the tracked watch: ${JSON.stringify(delays)}`);
  assert.ok(!delays.includes(250), `settle fell back to the old 250ms watch: ${JSON.stringify(delays)}`);
});

test('a quiet click keeps the pre-tracker timing', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://bench.example:${port}/quiet` })).data;
  assert.ok(tab.id, `tab did not open: ${stderr}`);
  await api(`/v1/tabs/${tab.id}/snapshot`);
  const started = Date.now();
  const reply = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'click', selector: '#qb', epoch: tab.epoch });
  const elapsed = Date.now() - started;
  console.log(`quiet click reply: ${elapsed}ms, settledMs=${reply.data.effect && reply.data.effect.settledMs}`);
  assert.equal(reply.status, 200, JSON.stringify(reply.data));
  // Fast, but not bounded tight: on a starved runner the click's delivery
  // wait alone is ~350ms. The cap (~1.5s) is the regression this proves out.
  assert.ok(elapsed < 1500, `a click that starts nothing answered in ${elapsed}ms`);
});

test('wrapped setTimeout, clearTimeout, fetch and XHR behave normally', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://bench.example:${port}/quiet` })).data;
  assert.ok(tab.id, `tab did not open: ${stderr}`);
  await api(`/v1/tabs/${tab.id}/snapshot`);
  // The click installs and arms the page wrappers; they stay wrapped after.
  const click = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'click', selector: '#qb', epoch: tab.epoch });
  assert.equal(click.status, 200, JSON.stringify(click.data));
  const probe = await api(`/v1/tabs/${tab.id}/actions`, 'POST', {
    action: 'eval', epoch: tab.epoch, approval: harnessApproval(tab),
    code: `(async () => {
      const fired = [];
      const id = setTimeout(function () { fired.push('fired'); }, 0);
      const skipped = setTimeout(function () { fired.push('bad'); }, 0);
      clearTimeout(skipped);
      await new Promise(function (r) { setTimeout(r, 30); });
      const text = await fetch('/slow-json').then(function (r) { return r.text(); });
      const xhrText = await new Promise(function (resolve, reject) {
        const x = new XMLHttpRequest();
        x.addEventListener('load', function () { resolve(x.responseText); });
        x.addEventListener('error', function () { reject(new Error('xhr failed')); });
        x.open('GET', '/slow-json');
        x.send();
      });
      return JSON.stringify({ idType: typeof id, fired, text, xhrText });
    })()`,
  });
  assert.equal(probe.status, 200, JSON.stringify(probe.data));
  const out = JSON.parse(probe.data.value);
  assert.equal(out.idType, 'number');
  assert.deepEqual(out.fired, ['fired'], 'setTimeout returns a usable id and clearTimeout cancels');
  assert.equal(out.text, 'Fetched payload text');
  assert.equal(out.xhrText, 'Fetched payload text');
});

test('the wrappers are indistinguishable from the natives they replaced', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://bench.example:${port}/quiet` })).data;
  assert.ok(tab.id, `tab did not open: ${stderr}`);
  const probeCode = `JSON.stringify({
    names: [setTimeout.name, clearTimeout.name, fetch.name, XMLHttpRequest.prototype.send.name, Function.prototype.toString.name],
    lens: [setTimeout.length, clearTimeout.length, fetch.length, XMLHttpRequest.prototype.send.length, Function.prototype.toString.length],
    sources: [setTimeout, clearTimeout, fetch, XMLHttpRequest.prototype.send, Function.prototype.toString].map(String),
    own: Object.getOwnPropertyNames(setTimeout).sort(),
    stringKeys: Object.getOwnPropertyNames(window).filter(function (k) { return /hermes|followup|hw\\./i.test(k); }),
    symbolKeys: Object.getOwnPropertySymbols(window).map(String).filter(function (s) { return /hermes|workspace/i.test(s); }),
  })`;
  const evalOn = (epoch) => api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'eval', code: probeCode, epoch, approval: harnessApproval(tab, epoch) });
  // Before the first arm the tracker is already planted by the document-start
  // seed, already disguised, and inert.
  const early = await evalOn(tab.epoch);
  assert.equal(early.status, 200, JSON.stringify(early.data));
  assert.deepEqual(JSON.parse(early.data.value).sources, [
    'function setTimeout() { [native code] }', 'function clearTimeout() { [native code] }',
    'function fetch() { [native code] }', 'function send() { [native code] }', 'function toString() { [native code] }',
  ], 'the document-start wrappers report native sources before any arm');
  const click = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'click', selector: '#qb', epoch: tab.epoch });
  assert.equal(click.status, 200, JSON.stringify(click.data));
  const probe = await evalOn(tab.epoch);
  assert.equal(probe.status, 200, JSON.stringify(probe.data));
  const out = JSON.parse(probe.data.value);
  assert.deepEqual(out.names, ['setTimeout', 'clearTimeout', 'fetch', 'send', 'toString']);
  assert.deepEqual(out.lens, [1, 0, 1, 0, 0]);
  for (const source of out.sources) assert.match(source, /^function \w+\(\) \{ \[native code\] \}$/, source);
  assert.deepEqual(out.own, ['length', 'name'], 'no arguments/caller leftovers on the wrappers');
  assert.deepEqual(out.stringKeys, [], 'no enumerable marker globals');
  assert.deepEqual(out.symbolKeys, [], 'no named symbol markers');
});

test('a fetch bound at module init still counts once an action arms the tracker', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://bench.example:${port}/bound` })).data;
  assert.ok(tab.id, `tab did not open: ${stderr}`);
  await api(`/v1/tabs/${tab.id}/snapshot`);
  const reply = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'click', selector: '#bb', epoch: tab.epoch });
  assert.equal(reply.status, 200, JSON.stringify(reply.data));
  assert.ok(reply.data.effect.text.includes('Fetched payload text'), `effect.text: ${JSON.stringify(reply.data.effect.text)}`);
  assert.ok(reply.data.effect.settledMs >= 200, `the pre-bound request was not counted: ${reply.data.effect.settledMs}`);
});

test('a page\'s own "press down arrow" hint survives the extension filter', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://bench.example:${port}/hint` })).data;
  assert.ok(tab.id, `tab did not open: ${stderr}`);
  const snap = await api(`/v1/tabs/${tab.id}/snapshot`);
  assert.equal(snap.status, 200);
  assert.ok(snap.data.text.includes('Press down arrow to select'), `snapshot lost the hint: ${JSON.stringify(snap.data.text)}`);
});

test('read and wait steps refresh the baseline so the effect does not repeat them', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://bench.example:${port}/async` })).data;
  assert.ok(tab.id, `tab did not open: ${stderr}`);
  await api(`/v1/tabs/${tab.id}/snapshot`);
  const reply = await api(`/v1/tabs/${tab.id}/actions`, 'POST', {
    action: 'batch', epoch: tab.epoch,
    steps: [
      { action: 'click', selector: '#ab' },
      { action: 'wait', text: 'Async result appeared', timeout: 10000 },
      { action: 'read', maxChars: 2000 },
    ],
  });
  assert.equal(reply.status, 200, JSON.stringify(reply.data));
  assert.ok(reply.data.results.every((step) => step.ok), JSON.stringify(reply.data.results));
  const read = reply.data.results[2];
  assert.ok(read.text.includes('Async result appeared'), `read text: ${JSON.stringify(read.text)}`);
  assert.ok(!reply.data.effect.text.includes('Async result appeared'), `effect.text repeats the read: ${JSON.stringify(reply.data.effect)}`);
});

test('a snapshot right after open waits for a late same-origin iframe', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://bench.example:${port}/frame-outer` })).data;
  assert.ok(tab.id, `tab did not open: ${stderr}`);
  const snap = (await api(`/v1/tabs/${tab.id}/snapshot`)).data;
  assert.equal(snap.loading, false);
  assert.ok(snap.elements.some((e) => e.name === 'Coupon code'), `iframe input missing: ${JSON.stringify(snap.elements)}`);
  assert.ok(snap.elements.some((e) => e.name === 'Apply'), `iframe button missing: ${JSON.stringify(snap.elements)}`);
});

test('a frame that never loads ends the wait and the snapshot says loading', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://bench.example:${port}/frame-stuck` })).data;
  assert.ok(tab.id, `tab did not open: ${stderr}`);
  const started = Date.now();
  const snap = (await api(`/v1/tabs/${tab.id}/snapshot`)).data;
  assert.equal(snap.loading, true);
  assert.ok(snap.elements.some((e) => e.name === 'Outer'));
  assert.ok(Date.now() - started < 4000, `wait was not bounded: ${Date.now() - started}ms`);
});

test('custom elements and ARIA widgets in shadow roots become refs that toggle', { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 }, async () => {
  const tab = (await api('/v1/tabs', 'POST', { url: `http://bench.example:${port}/widgets` })).data;
  assert.ok(tab.id, `tab did not open: ${stderr}`);
  const direct = await CDP.connect(`http://127.0.0.1:${cdpPort}`);
  const page = await direct.page(tab.targetId);
  // Pin the renderer clock: this tests shadow traversal, not the 200ms CPU budget.
  await page.executeJavaScript('window.widgetNow = performance.now; performance.now = () => 0');
  let snap;
  try { snap = (await api(`/v1/tabs/${tab.id}/snapshot?maxElements=300`)).data; }
  finally {
    await page.executeJavaScript('performance.now = window.widgetNow; delete window.widgetNow');
    direct.socket.close();
  }
  assert.equal(snap.truncated.elements, false, 'the semantic fixture must collect all controls');
  const sw = snap.elements.find((e) => e.role === 'switch' && /Notifications/.test(e.name || ''));
  assert.ok(sw, `shadow switch missing past 80 shadow roots: ${JSON.stringify(snap.elements)}`);
  assert.match(sw.name, /off/);
  const aria = snap.elements.find((e) => e.role === 'switch' && /Dark mode/.test(e.name || ''));
  assert.ok(aria, `ARIA switch on a custom host missing: ${JSON.stringify(snap.elements)}`);
  assert.ok(snap.elements.some((e) => e.role === 'x-tab' && e.name === 'Billing'), 'focusable custom element missing');
  assert.ok(!snap.elements.some((e) => e.role === 'pre'), 'a tabindex code block is not a control');
  const click = (await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'click', ref: sw.ref, epoch: tab.epoch })).data;
  assert.ok(click.ok !== false, JSON.stringify(click));
  const checked = await api(`/v1/tabs/${tab.id}/actions`, 'POST', { action: 'eval', code: "document.querySelector('x-switch').shadowRoot.querySelector('input').checked", epoch: tab.epoch });
  assert.equal(checked.data.value, true, `click did not toggle: ${JSON.stringify(click)}`);
});

const live = { skip: !chrome && 'no Chrome found (set HERMES_TEST_CHROME)', timeout: 60000 };
const openTab = async (route) => { const tab = (await api('/v1/tabs', 'POST', { url: `http://bench.example:${port}${route}` })).data; assert.ok(tab.id, `tab did not open: ${stderr}`); return tab; };
const act = (tab, body) => api(`/v1/tabs/${tab.id}/actions`, 'POST', { epoch: tab.epoch, ...body });
const pageText = async (tab, selector) => (await act(tab, { action: 'eval', code: `document.querySelector(${JSON.stringify(selector)}).textContent` })).data.value;

test('refs from one snapshot survive a page that re-renders its list after every step', live, async () => {
  const tab = await openTab('/todos');
  const snap = (await api(`/v1/tabs/${tab.id}/snapshot`)).data;
  const ref = (rx, role) => snap.elements.find((e) => rx.test(e.name || '') && (!role || e.role === role)).ref;
  const deletes = snap.elements.filter((e) => e.name === 'Hide');
  assert.deepEqual(deletes.map((e) => e.row), ['Walk dog', 'Pay rent', 'Old task'], 'repeated names carry their row');
  const reply = await act(tab, { action: 'batch', generation: snap.generation, steps: [
    { action: 'type', ref: ref(/New todo/), text: 'Buy milk' }, { action: 'press', key: 'Enter' },
    { action: 'click', ref: ref(/^Walk dog/, 'input') }, { action: 'click', ref: ref(/^Pay rent/, 'input') },
    { action: 'click', ref: deletes.find((e) => e.row === 'Old task').ref }] });
  assert.ok(reply.data.results.every((r) => r.ok), JSON.stringify(reply.data.results));
  const state = await act(tab, { action: 'eval', approval: harnessApproval(tab), code: "[...document.querySelectorAll('li')].map((li) => li.textContent.trim().replace(/\\s+Hide$/, '') + (li.querySelector('input').checked ? '+' : '')).join(',')" });
  assert.equal(state.data.value, 'Walk dog+,Pay rent+,Buy milk');
  // With the caller's generation the reply is a delta, and the ticking counter is not a control change.
  assert.ok(Array.isArray(reply.data.changed) && Array.isArray(reply.data.removed), JSON.stringify(reply.data));
  assert.ok(reply.data.removed.includes(deletes[2].ref), 'the deleted row\'s Hide is reported removed');
  assert.equal(reply.data.elements, undefined);
});

test('a re-rendered control with an identical twin goes stale instead of guessing', live, async () => {
  const tab = await openTab('/twins');
  const snap = (await api(`/v1/tabs/${tab.id}/snapshot`)).data;
  const [first, second] = snap.elements.filter((e) => e.name === 'Same');
  assert.ok(first && second);
  const one = await act(tab, { action: 'click', ref: second.ref });
  assert.equal(one.status, 200, JSON.stringify(one.data));
  assert.equal(await pageText(tab, '#out'), 'clicked 1 after 0');
  // The reply re-listed the twins under fresh refs; the old ones name nothing.
  const stale = await act(tab, { action: 'click', ref: first.ref });
  assert.equal(stale.status, 409, JSON.stringify(stale.data));
  assert.match(stale.data.error, /Stale or unknown reference/);
  assert.equal(await pageText(tab, '#out'), 'clicked 1 after 0', 'nothing was clicked on a guess');
});

test('a ref attribute planted by the page cannot redirect a ref, and a new document voids the old ones', live, async () => {
  const tab = await openTab('/decoy');
  const snap = (await api(`/v1/tabs/${tab.id}/snapshot`)).data;
  const save = snap.elements.find((e) => e.name === 'Save');
  const reply = await act(tab, { action: 'click', ref: save.ref });
  assert.equal(reply.status, 200, JSON.stringify(reply.data));
  assert.equal(await pageText(tab, '#out'), 'good');
  const decoy = snap.elements.find((e) => e.name === 'Reset layout');
  await act(tab, { action: 'navigate', url: `http://bench.example:${port}/decoy` });
  const old = await act(tab, { action: 'click', ref: decoy.ref });
  assert.equal(old.status, 409, `a ref from the old document still acted: ${JSON.stringify(old.data)}`);
  const fresh = (await api(`/v1/tabs/${tab.id}/snapshot`)).data;
  const oldest = Math.max(...snap.elements.map((e) => Number(e.ref.slice(1))));
  assert.ok(fresh.elements.every((e) => Number(e.ref.slice(1)) > oldest), 'refs in a new document never reuse old numbers');
});

test('dialogs and banners over the page are named with what closes them', live, async () => {
  const tab = await openTab('/overlay');
  const snap = (await api(`/v1/tabs/${tab.id}/snapshot`)).data;
  assert.equal(snap.overlays.length, 2, JSON.stringify(snap.overlays));
  assert.equal(snap.overlays[0].name, 'Join our newsletter');
  assert.equal(snap.overlays[0].closeName, 'No thanks');
  assert.equal(snap.overlays[1].closeName, 'Reject all', 'the choice that shares nothing is offered first');
  const add = snap.elements.find((e) => e.name === 'Add to cart');
  const covered = await act(tab, { action: 'click', ref: add.ref });
  assert.equal(covered.status, 400);
  assert.match(covered.data.error, new RegExp(`covered by "Join our newsletter"\\. Close it first: click ${snap.overlays[0].close} \\("No thanks"\\)`));
  const done = await act(tab, { action: 'batch', steps: snap.overlays.map((o) => ({ action: 'click', ref: o.close })).concat({ action: 'click', ref: add.ref }) });
  assert.ok(done.data.results.every((r) => r.ok), JSON.stringify(done.data.results));
  assert.equal(await pageText(tab, '#out'), 'added');
  assert.equal(done.data.overlays, undefined, 'a cleared page carries no overlays');
  const shell = await openTab('/shell');
  assert.equal((await api(`/v1/tabs/${shell.id}/snapshot`)).data.overlays, undefined, 'an app whose whole shell is fixed is the page, not an overlay');
});

test('a control can be named instead of referenced, inside shadow roots too', live, async () => {
  const tab = await openTab('/named');
  const typed = await act(tab, { action: 'batch', steps: [{ action: 'type', name: 'callsign', text: 'ORCA-7' }, { action: 'click', name: 'Transmit', role: 'button' }] });
  assert.ok(typed.data.results.every((r) => r.ok), JSON.stringify(typed.data.results));
  assert.match(typed.data.results[0].ref, /^e\d+$/, 'a named step reports the ref it resolved to');
  assert.equal(await pageText(tab, '#out'), 'sent ORCA-7');
  const missing = await act(tab, { action: 'click', name: 'Launch' });
  assert.match(missing.data.error, /No visible control is named exactly "Launch"/);
  const todos = await openTab('/todos');
  const many = await act(todos, { action: 'click', name: 'Hide' });
  assert.match(many.data.error, /3 controls match "Hide": e\d+ "Hide" \(row "Walk dog"\)/);
  const one = await act(todos, { action: 'click', name: 'Hide', row: 'pay rent' });
  assert.equal(one.status, 200, JSON.stringify(one.data));
  assert.equal(await act(todos, { action: 'eval', code: "[...document.querySelectorAll('li')].map((li) => li.textContent.trim()).join('|')" }).then((r) => r.data.value), 'Walk dog Hide|Old task Hide');
  const nav = await act(tab, { action: 'click', name: 'Next', role: 'link' });
  assert.equal(nav.data.effect.navigated, true, JSON.stringify(nav.data.effect));
});

test('a reply names the tab its action opened and answers dialogs the way the action said', live, async () => {
  const tab = await openTab('/popup');
  const opened = await act(tab, { action: 'click', name: 'Reveal code' });
  assert.equal(opened.data.opened?.length, 1, JSON.stringify(opened.data));
  assert.match(opened.data.opened[0].tabId, /^[\w-]+$/);
  assert.ok(Number.isInteger(opened.data.opened[0].epoch));
  const popup = (await api(`/v1/tabs/${opened.data.opened[0].tabId}/snapshot`)).data;
  assert.match(popup.text, /Page B body/, 'the opened tab is readable by its id');
  const dismissed = await act(tab, { action: 'click', name: 'Run cleanup' });
  assert.deepEqual(dismissed.data.dialogs.map((d) => [d.type, d.accepted]), [['alert', true], ['confirm', false]]);
  assert.match(dismissed.data.dialogs[1].note, /dialog: \{accept: true\}/);
  assert.equal(await pageText(tab, '#out'), 'ok=false name=null');
  const answered = await act(tab, { action: 'click', name: 'Run cleanup', dialog: { accept: true, text: 'eval-42' } });
  assert.deepEqual(answered.data.dialogs.map((d) => [d.type, d.accepted]), [['alert', true], ['confirm', true], ['prompt', true]]);
  assert.equal(await pageText(tab, '#out'), 'ok=true name=eval-42');
  const after = await act(tab, { action: 'click', name: 'Run cleanup' });
  assert.equal(after.data.dialogs[1].accepted, false, 'an answer lasts only for the action that carried it');
});

test('rebinding needs evidence: no row text, another hash route, or a partial view never rebind', live, async () => {
  const tab = await openTab('/review#/a');
  const snap = (await api(`/v1/tabs/${tab.id}/snapshot`)).data;
  assert.equal(snap.overlays[0].closeName, 'Cancel', 'a confirm dialog offers Cancel, never Continue');
  await act(tab, { action: 'click', ref: snap.overlays[0].close });
  const [first, second] = snap.elements.filter((e) => e.name === 'Hide');
  assert.equal(first.row, undefined, 'rows too long to read give no row');
  assert.equal((await act(tab, { action: 'click', ref: first.ref })).status, 200);
  const stale = await act(tab, { action: 'click', ref: second.ref });
  assert.equal(stale.status, 409, `a repeated name with no row text was rebound: ${JSON.stringify(stale.data)}`);
  assert.equal(await pageText(tab, '#out'), 'deleted 0');
  const save = snap.elements.find((e) => e.name === 'Save');
  await act(tab, { action: 'eval', approval: harnessApproval(tab), code: "location.hash = '#/b'" });
  const moved = await act(tab, { action: 'click', ref: save.ref });
  assert.equal(moved.status, 409, `a ref followed a control onto another hash route: ${JSON.stringify(moved.data)}`);
  assert.equal(await pageText(tab, '#out'), 'deleted 0');
  const both = await act(tab, { action: 'click', ref: save.ref, name: 'Save' });
  assert.match(both.data.error, /Target one way/);
  const todos = await openTab('/todos');
  const stateful = await act(todos, { action: 'click', name: 'Walk dog off', role: 'checkbox' });
  assert.equal(stateful.status, 200, `a name as the snapshot lists it, state words included: ${JSON.stringify(stateful.data)}`);
  assert.equal(stateful.data.resolved, 'Walk dog off');
});

test('a name lookup that opens a new page\'s store numbers past every ref the tab handed out', live, async () => {
  const tab = await openTab('/hop-a');
  const snap = (await api(`/v1/tabs/${tab.id}/snapshot`)).data;
  const lowest = snap.elements.map((e) => e.ref).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))[0];
  // No read between the steps: the lookup on the new page opens its store.
  const reply = await act(tab, { action: 'batch', steps: [{ action: 'click', name: 'Go' }, { action: 'click', name: 'Beta' }, { action: 'click', ref: lowest }] });
  assert.deepEqual(reply.data.results.map((r) => r.ok), [true, true, false], JSON.stringify(reply.data.results));
  assert.ok(Number(reply.data.results[1].ref.slice(1)) > Math.max(...snap.elements.map((e) => Number(e.ref.slice(1)))), `the new page reused an old number: ${reply.data.results[1].ref}`);
  assert.match(reply.data.results[2].error, /Stale or unknown reference/);
  assert.equal(await pageText(tab, '#out'), 'B', 'the old page\'s ref clicked nothing on the new page');
});

test('only an exact name acts; near matches come back as suggestions, and a cut-short lookup says so', live, async () => {
  const tab = await openTab('/hop-b');
  const near = await act(tab, { action: 'click', name: 'Cancel' });
  assert.equal(near.status, 400);
  assert.match(near.data.error, /No visible control is named exactly "Cancel"\. Close matches: e\d+ "Cancel reminder"/);
  assert.equal(await pageText(tab, '#out'), '', 'a near match is never clicked');
  const exact = await act(tab, { action: 'click', name: 'cancel  REMINDER' });
  assert.equal(exact.status, 200, 'case and spacing do not matter');
  assert.equal(await pageText(tab, '#out'), 'C');
  const crowd = await openTab('/crowd');
  const cut = await act(crowd, { action: 'click', name: 'Item 3' });
  assert.equal(cut.status, 409, `a lookup that did not read the whole page never acts: ${JSON.stringify(cut.data)}`);
  assert.match(cut.data.error, /not confirmed as the only match/);
  // The refusal hands back the ref it resolved to, so the caller can opt in.
  const ref = /It resolved to (e\d+)/.exec(cut.data.error)?.[1];
  assert.ok(ref, `the refusal names the resolved ref: ${cut.data.error}`);
  const retry = await act(crowd, { action: 'click', ref });
  assert.equal(retry.status, 200, JSON.stringify(retry.data));
});

test('the app refuses an unapproved commit at dispatch, however it is targeted, and lets look-alikes through', live, async () => {
  const tab = await openTab('/checkout');
  const out = async () => /did:\w+|none/.exec((await act(tab, { action: 'read', maxChars: 4000 })).data.text)[0];
  const refused = async (body, what) => {
    const reply = await act(tab, body);
    assert.equal(reply.status, 403, `${what}: ${JSON.stringify(reply.data)}`);
    assert.match(reply.data.error, /^commit_required: /, what);
    assert.equal(await out(), 'none', `${what} reached the page`);
  };
  await refused({ action: 'click', name: 'Place order' }, 'a name target');
  await refused({ action: 'click', selector: 'form > button:last-child' }, 'a structural selector');
  await refused({ action: 'click', selector: '#icon' }, 'an icon-only button named by aria-label');
  await refused({ action: 'click', selector: '#titled' }, 'an icon-only button named by title');
  await refused({ action: 'click', selector: '#sly' }, 'a name spelled with a Cyrillic letter and a zero-width space');
  await refused({ action: 'click', x: 470, y: 320 }, 'a click by position');
  await refused({ action: 'click', selector: '#lbl' }, 'a label whose control is a hidden Pay submit');
  await refused({ action: 'click', selector: '#masked' }, 'an aria-label that hides a visible "Place order"');
  await refused({ action: 'click', selector: '#inner' }, 'a same-origin frame whose inside is a commit button');
  await refused({ action: 'double_click', name: 'Place order' }, 'a double click');
  await refused({ action: 'press', name: 'Email', key: 'Enter' }, 'Enter in a field whose form places the order');
  // A refused targeted Enter now leaves focus untouched; focus the field
  // with a harmless Space before testing an untargeted carriage return.
  assert.equal((await act(tab, { action: 'press', name: 'Email', key: 'Space' })).status, 200);
  await refused({ action: 'press', key: '\r' }, 'a raw carriage return in the focused field');
  await refused({ action: 'eval', code: 'document.title = "x"' }, 'a page script that writes');
  assert.equal((await act(tab, { action: 'eval', code: 'document.title' })).status, 200, 'a page script that only reads is not a commit');
  assert.equal((await act(tab, { action: 'cdp', method: 'Runtime.evaluate', params: { expression: '1' } })).status, 200, 'a read-only Runtime.evaluate passes');
  await refused({ action: 'cdp', method: 'Runtime.evaluate', params: { expression: 'document.title = "x"' } }, 'a Runtime.evaluate script that writes');
  await refused({ action: 'cdp', method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', key: 'Enter' } }, 'raw DevTools input');
  await refused({ action: 'reload' }, 'a reload of a page with a commit control');
  await refused({ action: 'navigate', url: `http://bench.example:${port}/checkout/complete` }, 'a same-origin action address');
  const batch = await act(tab, { action: 'batch', steps: [{ action: 'type', name: 'Email', text: 'a@b.co' }, { action: 'click', name: 'Place order' }] });
  assert.deepEqual(batch.data.results.map((r) => r.ok), [true, false], JSON.stringify(batch.data.results));
  assert.match(batch.data.results[1].error, /^commit_required: "Place order"/);
  assert.equal(await out(), 'none');
  // A control the reply revealed is judged by its live name, whatever the router has seen.
  const shown = await act(tab, { action: 'click', name: 'Continue' });
  assert.equal(shown.status, 200, JSON.stringify(shown.data));
  const revealed = [...(shown.data.elements || []), ...(shown.data.changed || [])].find((e) => e.name === 'Confirm and pay');
  assert.ok(revealed, JSON.stringify(shown.data));
  await refused({ action: 'click', ref: revealed.ref }, 'a button a delta revealed');

  for (const [name, what] of [['Add to cart', 'cart'], ['Send code', 'code'], ['Pay with Google Pay', 'gpay'], ['Purchase history', 'history'], ['Delete filter', 'chip']]) {
    const reply = await act(tab, { action: 'click', name });
    assert.equal(reply.status, 200, `${name}: ${JSON.stringify(reply.data)}`);
    assert.equal(await out(), `did:${what}`, name);
  }
  assert.equal((await act(tab, { action: 'press', name: 'Email', key: ' ' })).status, 200, 'a space in a field submits nothing');
  assert.equal((await act(tab, { action: 'click', name: 'Email' })).status, 200, 'clicking into a field submits nothing');
  assert.equal((await act(tab, { action: 'cdp', method: 'DOM.getDocument' })).status, 200, 'a read-only DevTools call passes');
  const inject = await act(tab, { action: 'cdp', method: 'Page.addScriptToEvaluateOnNewDocument', params: { source: '1' } });
  assert.equal(inject.status, 400);
  assert.match(inject.data.error, /not available to agents/);
});

test('input that lands in a cross-origin frame needs approval, since the app cannot read a name there', live, async () => {
  const tab = await openTab('/embed');
  assert.equal((await act(tab, { action: 'wait', text: 'ready' })).status, 200);
  for (const [body, what] of [[{ action: 'click', x: 400, y: 260 }, 'a click by position'], [{ action: 'click', selector: '#xo' }, 'a click on the frame element']]) {
    const reply = await act(tab, body);
    assert.equal(reply.status, 403, `${what}: ${JSON.stringify(reply.data)}`);
    assert.match(reply.data.error, /^commit_required: .*cross-origin frame/, what);
  }
  assert.equal((await act(tab, { action: 'click', name: 'Plain' })).status, 200, 'the page around the frame still works');
});

test('an approval lets one commit through once, on its tab and epoch, within 120 seconds', live, async () => {
  const tab = await openTab('/checkout');
  const out = async () => /did:\w+|none/.exec((await act(tab, { action: 'read', maxChars: 4000 })).data.text)[0];
  const approval = (extra = {}) => ({ nonce: crypto.randomUUID(), kind: 'purchase', summary: 'One desk lamp', issuedAt: Date.now(), tabId: tab.id, epoch: tab.epoch, ...extra });
  const once = approval();
  const batch = { action: 'batch', approval: once, steps: [{ action: 'type', name: 'Email', text: 'a@b.co' }, { action: 'click', name: 'Place order' }] };
  bindApproval(batch, (await api(`/v1/tabs/${tab.id}/snapshot`)).data);
  const ok = await act(tab, batch);
  assert.deepEqual(ok.data.results.map((r) => r.ok), [true, true], JSON.stringify(ok.data));
  assert.equal(await out(), 'did:order');
  const again = await act(tab, { action: 'click', name: 'Buy now', approval: once });
  assert.equal(again.status, 403);
  assert.match(again.data.error, /^approval_invalid: the approval was already used/);
  for (const [extra, why] of [[{ issuedAt: Date.now() - 121000 }, /expired/], [{ issuedAt: Date.now() + 60000 }, /expired/], [{ epoch: tab.epoch + 1 }, /another tab or control epoch/], [{ tabId: 'another-tab' }, /another tab or control epoch/], [{ kind: 'shopping' }, /needs nonce, kind/]]) {
    const reply = await act(tab, { action: 'click', selector: '#titled', approval: approval(extra) });
    assert.equal(reply.status, 403, JSON.stringify(extra));
    assert.match(reply.data.error, why);
  }
  assert.equal(await out(), 'did:order', 'no refused approval reached the page');
  const scriptBody = { action: 'eval', code: 'document.querySelector("#out").textContent', approval: approval() };
  bindApproval(scriptBody, (await api(`/v1/tabs/${tab.id}/snapshot`)).data);
  const script = await act(tab, scriptBody);
  assert.equal(script.data.value, 'did:order', 'an approved page script runs');
});

test('Enter in a field outside a form is refused while the page shows a commit control, and passes where it shows none', live, async () => {
  const chat = await openTab('/chat');
  const refused = await act(chat, { action: 'press', name: 'Message', key: 'Enter' });
  assert.equal(refused.status, 403, JSON.stringify(refused.data));
  assert.match(refused.data.error, /^commit_required: pressing Enter in a field outside a form here could set off "Delete conversation"/);
  assert.match((await act(chat, { action: 'read', maxChars: 2000 })).data.text, /none/);
  const notes = await openTab('/notes');
  const passed = await act(notes, { action: 'press', name: 'Note', key: 'Enter' });
  assert.equal(passed.status, 200, JSON.stringify(passed.data));
  // read, not eval: eval is refused when the commit-check probe fails to answer,
  // which flakes under a loaded macOS runner after the rest of this suite.
  assert.match((await act(notes, { action: 'read', maxChars: 2000 })).data.text, /did:noted/);
});

test('a link moved by hover is re-resolved before the click lands', live, async () => {
  for (const mode of ['ref', 'name', 'selector']) {
    const tab = await openTab('/shifting-link');
    const snap = (await api(`/v1/tabs/${tab.id}/snapshot`)).data;
    const ref = pick(snap.elements, e => e.name === 'Charles Babbage', 'article link');
    const target = mode === 'ref' ? { ref } : mode === 'name' ? { name: 'Charles Babbage' } : { selector: '#article' };
    const reply = await act(tab, { action: 'click', ...target });
    assert.equal(reply.status, 200, JSON.stringify(reply.data));
    assert.equal(reply.data.effect.navigated, true, 'the requested link must navigate, not toggle Appearance');
    assert.equal(reply.data.effect.url, `http://bench.example:${port}/nav-b`);
  }
});

test('an overlay appearing on hover receives no click intended for the link', live, async () => {
  const tab = await openTab('/covered-link');
  const snap = (await api(`/v1/tabs/${tab.id}/snapshot`)).data;
  const ref = pick(snap.elements, e => e.name === 'Charles Babbage', 'article link');
  const reply = await act(tab, { action: 'click', ref });
  assert.equal(reply.status, 400, JSON.stringify(reply.data));
  assert.equal(await pageText(tab, '#out'), 'untouched', 'the unverified overlay must never be pressed');
});

test('a double-click reply waits for work started by its first click', live, async () => {
  const tab = await openTab('/double-follow');
  const snap = (await api(`/v1/tabs/${tab.id}/snapshot`)).data;
  const ref = pick(snap.elements, e => e.name === 'Open details', 'details button');
  const reply = await act(tab, { action: 'double_click', ref });
  assert.equal(reply.status, 200, JSON.stringify(reply.data));
  assert.match(reply.data.effect.text, /First click finished/);
});

test('navigation replies lead with the new content within the existing limits', live, async () => {
  const tab = await openTab('/content-start');
  const snapshot = (await api(`/v1/tabs/${tab.id}/snapshot`)).data;
  const travel = pick(snapshot.elements, e => e.name === 'Travel', 'Travel category');
  const reply = await act(tab, { action: 'click', ref: travel });
  assert.equal(reply.status, 200, JSON.stringify(reply.data));
  assert.equal(reply.data.effect.navigated, true);
  assert.equal(reply.data.elements[0].name, 'Mountain journeys');
  assert.match(reply.data.effect.text, /^Travel books\nThe first book is Mountain journeys/);
  assert.ok(reply.data.elements.length <= 40);
  assert.equal(reply.data.unlisted, 56 - reply.data.elements.length);
  assert.ok(reply.data.effect.text.length <= 600);
  const follow = await act(tab, { action: 'click', ref: reply.data.elements[0].ref });
  assert.equal(follow.data.effect.url, `http://bench.example:${port}/nav-b`);
});

test('navigation replies expose Next for another click without a snapshot, including batches', live, async () => {
  for (const batch of [false, true]) {
    const tab = await openTab('/repeat-start');
    const snapshot = (await api(`/v1/tabs/${tab.id}/snapshot`)).data;
    const ref = pick(snapshot.elements, e => e.name === 'Next', 'Next');
    const click = { action: 'click', ref };
    const reply = await act(tab, batch ? { action: 'batch', steps: [click] } : click);
    assert.equal(reply.status, 200, JSON.stringify(reply.data));
    assert.equal(reply.data.effect.navigated, true, JSON.stringify(reply.data));
    assert.equal(reply.data.elements[0].name, 'A book');
    assert.equal(reply.data.elements.at(-1).name, 'Next');
    assert.equal(reply.data.elements.length, 40);
    assert.equal(reply.data.unlisted, 20);
    assert.equal(reply.data.clicked, undefined, 'click metadata stays internal');
    if (batch) assert.equal(reply.data.results[0].clicked, undefined);
    const follow = await act(tab, { action: 'click', name: 'Next', role: 'a' });
    assert.equal(follow.status, 200, JSON.stringify(follow.data));
    assert.equal(follow.data.effect.navigated, true, JSON.stringify(follow.data));
  }
});

// The desktop CI flake behind this test: on a starved runner the renderer
// answers the challenge preflight probe after its 3s bound, so a read-only
// eval — which cannot touch a challenge widget at all — was refused before it
// ever ran, and the three-step batch came back with one error result. Driven
// exactly: the main thread is blocked for 5s when the batch arrives, so no
// probe can answer in time while the evals themselves (15s bound) outlast it.
test('a batch of read-only evals outlives a renderer too slow for the challenge probe', live, async () => {
  const tab = await openTab('/quiet');
  const direct = await CDP.connect(`http://127.0.0.1:${cdpPort}`);
  try {
    const { sessionId } = await direct.send('Target.attachToTarget', { targetId: tab.targetId, flatten: true });
    // Fire and forget: its answer only comes once the loop ends.
    direct.send('Runtime.evaluate', { expression: '(() => { const t = Date.now(); while (Date.now() - t < 5000) {} })()' }, sessionId).catch(() => {});
    const reply = await act(tab, { action: 'batch', steps: [
      { action: 'eval', code: 'document.title' },
      { action: 'eval', code: 'location.href' },
      { action: 'eval', code: '1 + 1' },
    ] });
    assert.equal(reply.status, 200, JSON.stringify(reply.data));
    assert.equal(reply.data.results.length, 3, `every step ran: ${JSON.stringify(reply.data.results)}`);
    assert.equal(reply.data.results[0].value, 'quiet');
    assert.equal(reply.data.results[2].value, 2);
    // A script that can write still faces the probe: under the same block it
    // is refused, because the page could not be checked for a challenge.
    direct.send('Runtime.evaluate', { expression: '(() => { const t = Date.now(); while (Date.now() - t < 4500) {} })()' }, sessionId).catch(() => {});
    const write = await act(tab, { action: 'eval', code: "document.title = 'written'" });
    assert.equal(write.status, 503, JSON.stringify(write.data));
    assert.match(write.data.error, /challenge_check_failed/);
    assert.equal((await api(`/v1/tabs/${tab.id}/snapshot`)).data.title, 'quiet', 'the refused script never ran');
  } finally {
    direct.socket.close();
  }
});

test('Search moving after the policy hit focuses Search first try, never Appearance', live, async () => {
  const { createAgentInput } = require('../src/agent-input.cjs');
  const { requireActor } = require('../src/core.cjs');
  const { settleSnapshot } = require('../src/browser-page.cjs');
  const cdp = await CDP.connect(`http://127.0.0.1:${cdpPort}`);
  try {
    for (let run = 0; run < 3; run++) {
      const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
      try {
        const wc = await cdp.page(targetId);
        await wc.executeJavaScript(`document.body.innerHTML = '<style>button{position:fixed;left:100px;top:100px;width:180px;height:40px}#appearance{display:none}</style><button id="search" onclick="box.focus()">Search</button><button id="appearance" onclick="out.textContent=String(Number(out.textContent)+1)">Appearance</button><input id="box" aria-label="Search query"><p id="out">0</p>'`);
        const tab = { id: targetId, botId: 'bench-bot', controller: 'agent', epoch: 1, refs: new Set(), view: { webContents: wc } };
        const snapshot = settleSnapshot(tab, await wc.executeJavaScript(snapshotExpression()), 1);
        const ref = pick(snapshot.elements, e => e.name === 'Search', 'Search');
        const evaluate = wc.executeJavaScript;
        let checks = 0;
        wc.executeJavaScript = async code => {
          const result = await evaluate(code);
          if (code.includes('matches:') && ++checks === 1)
            await evaluate("search.style.top='240px';appearance.style.display='block'");
          return result;
        };
        const input = createAgentInput({ requireActor, isVisible: () => false, command: (_tab, method, params) => wc.command(method, params) });
        await input.perform(tab, { action: 'click', ref, epoch: 1 }, 'bench-bot');
        assert.deepEqual(await evaluate('({focused:document.activeElement.id,appearance:out.textContent})'), { focused: 'box', appearance: '0' });
      } finally { await cdp.send('Target.closeTarget', { targetId }); }
    }
  } finally { cdp.socket.close(); }
});
