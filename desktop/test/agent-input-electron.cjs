require('./window-fixture.cjs');
// Run: ./node_modules/.bin/electron test/agent-input-electron.cjs
// Uses a fresh temporary Electron profile, hidden windows and localhost only.
// Add --visible to watch the test fixture without activating its window.
const { app, BrowserWindow, WebContentsView, webContents } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createAgentInput } = require('../src/agent-input.cjs');
const { refsSource } = require('../src/browser-page.cjs');
const { requireActor } = require('../src/core.cjs');
const { quitFixture } = require('./electron-fixture.cjs');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-agent-input-'));
app.setPath('userData', temp);
app.setName('Hermes isolated input test');
let win, server;
const fixture = `<!doctype html><meta charset="utf-8"><style>body{font:20px system-ui;margin:30px}input,button{font:inherit;padding:12px}#space{height:1800px}</style><h1>Isolated agent input</h1><form id="form"><input id="entry" aria-label="Agent input" data-hermes-workspace-ref="s1-1"><button id="submit" data-hermes-workspace-ref="s1-2">Apply</button></form><button id="buy" type="button" title="Buy now" onclick="document.querySelector('#result').textContent='bought'"></button><p id="result">Waiting</p><div id="space"></div><script>window.events=[];for(const name of ['input','click','keydown','pointermove'])document.addEventListener(name,e=>events.push({type:e.type,trusted:e.isTrusted,key:e.key,x:e.clientX,y:e.clientY}));document.querySelector('#form').onsubmit=e=>{e.preventDefault();document.querySelector('#result').textContent='Confirmed: '+document.querySelector('#entry').value};</script>`;
const longForm = `<!doctype html><meta charset="utf-8"><style>body{font:20px system-ui;margin:30px}input,button{font:inherit;padding:12px}</style><form id="longform"><input id="custname" aria-label="Customer name" data-hermes-workspace-ref="s1-1"><div style="height:2200px"></div><button type="submit" id="order" data-hermes-workspace-ref="s1-2">Save details</button></form><p id="result">Waiting</p><script>longform.onsubmit=e=>{e.preventDefault();result.textContent='Submitted: '+custname.value}</script>`;
const widgets = `<!doctype html><meta charset="utf-8"><style>body{font:18px system-ui;margin:20px}#src,#dst,#h5src,#h5dst{display:inline-block;width:90px;height:50px;margin:8px;background:#ddd}#dst,#h5dst{background:#bdf}</style>
<input id="t" aria-label="t" data-hermes-workspace-ref="s1-1" value="hello world"><select id="sel" data-hermes-workspace-ref="s1-2"><option value="a">Alpha</option><option value="b">Beta</option><option value="c">Gamma</option></select>
<button id="dbl" data-hermes-workspace-ref="s1-3">double</button><div id="ctx" data-hermes-workspace-ref="s1-4" style="width:100px;height:40px;background:#ccc">ctx</div>
<input type="range" id="rng" min="0" max="100" value="0" data-hermes-workspace-ref="s1-5" style="width:300px"><br>
<div id="src" data-hermes-workspace-ref="s1-6">src</div><div id="dst" data-hermes-workspace-ref="s1-7">dst</div>
<div id="h5src" draggable="true" data-hermes-workspace-ref="s1-8">h5</div><div id="h5dst" data-hermes-workspace-ref="s1-9">h5 drop</div>
<form id="f1"><input name="q" value="1"><button id="sub" name="which" value="primary" data-hermes-workspace-ref="s1-10">Go</button></form>
<form id="f2"><button id="prev" onclick="event.preventDefault()" data-hermes-workspace-ref="s1-11">Prevented</button></form>
<form id="f3"><fieldset disabled><button id="fsd" data-hermes-workspace-ref="s1-12">Disabled</button></fieldset></form>
<select id="hs" style="display:none" data-hermes-workspace-ref="s1-13"><option value="x">X</option><option value="y">Y</option></select>
<script>window.submits=[];for(const f of [f1,f2,f3])f.addEventListener('submit',e=>{e.preventDefault();submits.push([e.target.id,e.submitter&&e.submitter.name+'='+e.submitter.value])});
window.log={moves:0,keys:[],selChange:[]};
dbl.addEventListener('dblclick',e=>log.dbl=e.isTrusted);ctx.addEventListener('contextmenu',e=>{log.ctx=[e.isTrusted,e.button]});
sel.addEventListener('change',e=>log.selChange.push([e.target.value,e.isTrusted]));
t.addEventListener('keydown',e=>log.keys.push([e.key,e.code,e.keyCode]));
src.addEventListener('mousedown',()=>{log.down=true});document.addEventListener('mousemove',e=>{if(e.buttons===1&&log.down)log.moves++});document.addEventListener('mouseup',e=>{if(log.down){log.up=e.target.id;log.down=false}});
h5src.addEventListener('dragstart',()=>log.h5start=true);document.addEventListener('drop',e=>{e.preventDefault();log.h5drop=e.target.id});document.addEventListener('dragover',e=>e.preventDefault());</script>`;
const humanPage = '<title>Human focus fixture</title><input id="human" value="Human draft stays here"><script>human.focus();human.setSelectionRange(6,11)</script>';
const shadowPage = `<!doctype html><meta charset="utf-8"><style>body{font:20px system-ui;margin:30px}</style>
<div id="host"></div><p id="result">Waiting</p>
<div style="position:relative"><button id="blocked" data-hermes-workspace-ref="s1-3" style="width:200px;height:44px">Blocked</button><div id="veil" style="position:absolute;inset:0;background:#fdd">overlay</div></div>
<script>const shadow = host.attachShadow({mode:'open'});shadow.innerHTML='<div id="ed" contenteditable="true" style="width:300px;height:44px;background:#eee" data-hermes-workspace-ref="s1-1"></div><button id="ok" data-hermes-workspace-ref="s1-2">Go</button>';shadow.getElementById('ok').onclick=()=>{result.textContent='Sent: '+shadow.getElementById('ed').textContent.trim()};</script>`;
async function value(wc, expression) { return wc.executeJavaScript(expression); }
// Fixture controls carry data-hermes-workspace-ref="s1-N" as a marker; the
// page's ref store (the only thing refs resolve through) learns them as eN,
// the way a snapshot would have issued them.
async function bindRefs(wc) {
  return wc.executeJavaScript(`(() => {
    const S = ${refsSource()};
    const roots = [document];
    for (let i = 0; i < roots.length; i++) for (const el of roots[i].querySelectorAll('*')) {
      if (el.shadowRoot) roots.push(el.shadowRoot);
      const mark = /^s1-(\\d+)$/.exec(el.getAttribute('data-hermes-workspace-ref') || '');
      if (mark) { S.byNode.set(el, 'e' + mark[1]); S.byRef.set('e' + mark[1], { node: new WeakRef(el), key: '' }); }
    }
  })()`);
}
async function eventually(fn, predicate) {
  let result;
  for (let i = 0; i < 30; i++) { result = await fn(); if (predicate(result)) return result; await new Promise(r => setTimeout(r, 40)); }
  throw new Error(`Timed out waiting for browser input; last value: ${JSON.stringify(result)}`);
}
// Dispatched input is acked over CDP before the renderer applies it, so a
// page read taken the moment perform resolves can beat the events on a loaded
// runner. Await the value the action was meant to produce instead.
const equals = (got, expected) => JSON.stringify(got) === JSON.stringify(expected);
async function eventuallyEquals(fn, expected) {
  const got = await eventually(fn, value => equals(value, expected));
  assert.deepEqual(got, expected);
  return got;
}
app.whenReady().then(async () => {
  server = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(req.url === '/human' ? humanPage : req.url === '/longform' ? longForm : req.url === '/widgets' ? widgets : req.url === '/shadow' ? shadowPage : fixture); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const root = `http://127.0.0.1:${server.address().port}`;
  win = new BrowserWindow({ show: false, width: 1000, height: 720, webPreferences: { sandbox: true } });
  await win.loadURL(`${root}/human`);
  const view = new WebContentsView({ webPreferences: { sandbox: true, backgroundThrottling: false } });
  win.contentView.addChildView(view);
  const [width, height] = win.getContentSize();
  view.setBounds({ x: 0, y: 100, width: Math.min(900, width), height: Math.min(550, height - 100) });
  view.setVisible(false);
  await view.webContents.loadURL(root);
  await bindRefs(view.webContents);
  if (process.argv.includes('--visible')) win.showInactive();
  const tab = { id: 'fixture-tab', view, botId: 'fixture-agent', controller: 'agent', epoch: 1, refs: new Set(['e1', 'e2']) };
  const command = async (target, method, params) => {
    const debuggerSession = target.view.webContents.debugger;
    if (!debuggerSession.isAttached()) debuggerSession.attach('1.3');
    return debuggerSession.sendCommand(method, params);
  };
  const agent = createAgentInput({ command, requireActor });
  let appShortcutCalls = 0;
  view.webContents.on('before-input-event', (_event, input) => {
    if (agent.isDispatching(tab)) return;
    if ((input.meta || input.control) && input.key.toLowerCase() === 'l') appShortcutCalls++;
  });
  const focusedBefore = webContents.getFocusedWebContents()?.id;
  const humanBefore = await value(win.webContents, '({value:human.value,id:document.activeElement.id,start:human.selectionStart,end:human.selectionEnd})');
  const nativeFocusBefore = win.isFocused();
  async function perform(body) {
    const visibleBefore = view.getVisible();
    const result = await agent.perform(tab, { epoch: tab.epoch, ...body }, 'fixture-agent');
    assert.equal(webContents.getFocusedWebContents()?.id, focusedBefore, 'Agent stole the native WebContents focus');
    assert.equal(win.isFocused(), nativeFocusBefore, 'Agent activated its window');
    assert.equal(view.getVisible(), visibleBefore, 'Agent changed the selected tab');
    assert.deepEqual(await value(win.webContents, '({value:human.value,id:document.activeElement.id,start:human.selectionStart,end:human.selectionEnd})'), humanBefore, 'Agent changed the human draft, selection or DOM focus');
    return result;
  }
  for (const text of ['Discard this value', 'Background typing works', '', 'Final agent text']) {
    await perform({ action: 'type', ref: 'e1', text });
    await eventuallyEquals(() => value(view.webContents, 'entry.value'), text);
  }
  await perform({ action: 'click', ref: 'e2' });
  await eventuallyEquals(() => value(view.webContents, 'result.textContent'), 'Confirmed: Final agent text');
  await perform({ action: 'type', ref: 'e1', text: 'Enter submits' });
  await perform({ action: 'press', key: 'Enter' });
  await eventuallyEquals(() => value(view.webContents, 'result.textContent'), 'Confirmed: Enter submits');
  await assert.rejects(perform({ action: 'click', selector: '#buy' }), /commit_required: "Buy now"/);
  await assert.rejects(agent.guard(tab, { action: 'eval', code: 'go()' }), /commit_required: a page script on http:\/\/127\.0\.0\.1:\d+ can click/);
  await assert.rejects(agent.guard(tab, { action: 'eval', code: 'document.getElementById("buy").click()' }), /commit_required: a page script on http:\/\/127\.0\.0\.1:\d+ can click/);
  await agent.guard(tab, { action: 'eval', code: 'document.getElementById("buy").title' });
  await assert.rejects(agent.guard(tab, { action: 'cdp', method: 'Runtime.evaluate', params: { expression: 'document.getElementById("buy").click()' } }), /commit_required: a page script on http:\/\/127\.0\.0\.1:\d+ can act/);
  await agent.guard(tab, { action: 'cdp', method: 'Runtime.evaluate', params: { expression: 'document.getElementById("buy").title' } });
  await assert.rejects(agent.guard(tab, { action: 'cdp', method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: 10, y: 10, button: 'left', clickCount: 1 } }), /commit_required: the DevTools call Input\.dispatchMouseEvent/);
  assert.equal(await value(view.webContents, 'result.textContent'), 'Confirmed: Enter submits', 'a refused click sends nothing');
  console.log('PASS: an icon-only commit button, page scripts and raw DevTools input are refused at dispatch in Electron.');
  await value(view.webContents, `
    const income = document.createElement('button');
    income.id = 'income'; income.type = 'button'; income.setAttribute('aria-expanded', 'false');
    income.innerHTML = '<span>Business and Rental Income</span><small>1099-NEC, 1099-MISC, Schedule C, K-1s</small>';
    income.onclick = () => income.setAttribute('aria-expanded', String(income.getAttribute('aria-expanded') !== 'true'));
    document.body.prepend(income);
  `);
  await perform({ action: 'click', selector: '#income span' });
  await eventuallyEquals(() => value(view.webContents, 'income.getAttribute("aria-expanded")'), 'true');
  await value(view.webContents, `income.innerHTML = '<span>Schedule C - Submit return</span>';`);
  await assert.rejects(perform({ action: 'click', selector: '#income span' }), /commit_required/);
  assert.equal(await value(view.webContents, 'income.getAttribute("aria-expanded")'), 'true', 'an accordion attribute cannot exempt a real commit action');
  await value(view.webContents, 'income.remove()');
  console.log('PASS: tax-income disclosure text passes while a submission label stays gated.');
  // Refusal must happen before focusing a targeted commit button: the next
  // human key still belongs to their field, and no focus handler may run.
  await value(view.webContents, `entry.focus(); window.focusEffects = 0; document.getElementById('buy').addEventListener('focus', () => window.focusEffects++);`);
  for (const key of ['Space', 'Enter']) {
    const before = await value(view.webContents, '({focus:document.activeElement.id,scroll:scrollY,effects:window.focusEffects})');
    await assert.rejects(perform({ action: 'press', selector: '#buy', key }), /commit_required/);
    assert.deepEqual(await value(view.webContents, '({focus:document.activeElement.id,scroll:scrollY,effects:window.focusEffects})'), before, 'refused targeted key preserves focus, scroll and page effects');
  }
  await value(view.webContents, `const plain = document.createElement('div'); plain.id = 'plain'; plain.textContent = 'Wrapper'; document.body.prepend(plain); document.getElementById('buy').focus();`);
  const fallback = await value(view.webContents, '({focus:document.activeElement.id,scroll:scrollY,effects:window.focusEffects})');
  await assert.rejects(perform({ action: 'press', selector: '#plain', key: 'Space' }), /commit_required/);
  assert.deepEqual(await value(view.webContents, '({focus:document.activeElement.id,scroll:scrollY,effects:window.focusEffects})'), fallback, 'a nonfocusable target retains the real keyboard recipient');
  await perform({ action: 'press', selector: '#entry', key: 'Space' });
  assert.equal(await value(view.webContents, 'document.activeElement.id'), 'entry', 'a focusable field receives the key despite prior focus on a commit button');
  await value(view.webContents, `const far = document.createElement('button'); far.id = 'far'; far.textContent = 'Place order'; far.style.cssText = 'position:absolute;top:2500px'; document.body.append(far);`);
  const offscreen = await value(view.webContents, '({focus:document.activeElement.id,scroll:scrollY,effects:window.focusEffects})');
  await assert.rejects(perform({ action: 'press', selector: '#far', key: 'Enter' }), /commit_required/);
  assert.deepEqual(await value(view.webContents, '({focus:document.activeElement.id,scroll:scrollY,effects:window.focusEffects})'), offscreen, 'offscreen keyboard refusal does not scroll');
  console.log('PASS: targeted Space/Enter refusal leaves focus, scroll and page effects unchanged.');

  await perform({ action: 'move', x: 420, y: 210 });
  await eventuallyEquals(() => value(view.webContents, 'events.filter(e=>e.type==="pointermove").at(-1)'), { type: 'pointermove', trusted: true, key: undefined, x: 420, y: 210 });
  assert.match(await value(view.webContents, 'document.getElementById("hermes-workspace-agent-cursor").style.transform'), /420px, 210px/);
  await perform({ action: 'press', key: 'l', modifiers: ['meta'] });
  assert.equal(appShortcutCalls, 0);
  await perform({ action: 'scroll', y: 400 });
  await eventually(() => value(view.webContents, 'scrollY'), y => y > 0);
  await value(view.webContents, `(() => {
    const box = document.createElement('div'); box.id = 'scrollbox';
    box.style.cssText = 'position:fixed;right:20px;top:20px;width:180px;height:180px;overflow:auto';
    box.innerHTML = '<div style="height:1200px;background:#eee">Scrollable panel</div>';
    document.body.append(box);
  })()`);
  await perform({ action: 'scroll', selector: '#scrollbox', y: 300 });
  await eventually(() => value(view.webContents, 'scrollbox.scrollTop'), y => y > 0);
  await value(view.webContents, 'scrollbox.remove()');
  // A visible browser pane must also leave the human's composer alone.
  view.setVisible(true);
  await perform({ action: 'type', ref: 'e1', text: 'Visible agent pane' });
  await perform({ action: 'click', ref: 'e2' });
  await eventuallyEquals(() => value(view.webContents, 'result.textContent'), 'Confirmed: Visible agent pane');
  assert.equal(await value(view.webContents, 'events.filter(e=>["input","click","keydown"].includes(e.type)).every(e=>e.trusted)'), true, 'Input must be trusted Chromium events');
  await view.webContents.loadURL(`${root}/longform`);
  await bindRefs(view.webContents);
  tab.refs = new Set(['e1', 'e2']);
  await view.webContents.executeJavaScript('scrollTo(0,0)');
  await perform({ action: 'type', ref: 'e1', text: 'Offscreen submit' });
  await perform({ action: 'click', ref: 'e2' });
  await eventuallyEquals(() => value(view.webContents, 'result.textContent'), 'Submitted: Offscreen submit');
  await view.webContents.executeJavaScript('scrollTo(0,0)');
  await perform({ action: 'type', ref: 'e1', text: 'Selector submit' });
  await perform({ action: 'click', selector: 'button[type=submit]' });
  await eventuallyEquals(() => value(view.webContents, 'result.textContent'), 'Submitted: Selector submit');
  await view.webContents.loadURL(`${root}/widgets`);
  await bindRefs(view.webContents);
  tab.refs = new Set(['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8', 'e9', 'e10', 'e11', 'e12', 'e13']);
  const log = () => value(view.webContents, 'JSON.parse(JSON.stringify(window.log))');
  const selection = () => value(view.webContents, '[t.selectionStart,t.selectionEnd]');
  await perform({ action: 'press', ref: 'e1', key: 'End' });
  await perform({ action: 'press', key: 'a', modifiers: ['meta'] });
  if (process.platform === 'darwin') assert.deepEqual(await eventually(selection, got => equals(got, [0, 11])), [0, 11], 'Cmd+A selects the whole field on macOS');
  await perform({ action: 'press', key: 'ArrowLeft', modifiers: ['alt'] });
  if (process.platform === 'darwin') assert.deepEqual(await eventually(selection, got => equals(got, [6, 6])), [6, 6], 'Alt+Left moves the caret back one word');
  await perform({ action: 'type', ref: 'e1', text: 'hello world' });
  await perform({ action: 'press', key: '.' });
  await perform({ action: 'press', key: "'" });
  assert.equal(await eventually(() => value(view.webContents, 't.value'), got => got === "hello world.'"), "hello world.'", 'punctuation types its character');
  assert.deepEqual((await eventually(log, got => got.keys.length >= 2 && equals(got.keys.slice(-2), [['.', 'Period', 190], ["'", 'Quote', 222]]))).keys.slice(-2), [['.', 'Period', 190], ["'", 'Quote', 222]], 'punctuation keys report their real key, code and keyCode');
  const picked = await perform({ action: 'select', ref: 'e2', label: 'Beta' });
  assert.deepEqual(picked.matched, { by: 'label', value: 'b', label: 'Beta' });
  await perform({ action: 'select', selector: '#sel', value: 'c' });
  assert.deepEqual((await log()).selChange, [['b', false], ['c', false]]);
  assert.equal(await value(view.webContents, 'sel.value'), 'c');
  await assert.rejects(perform({ action: 'select', ref: 'e2', label: 'Delta' }), /no option matching.*Alpha/);
  await perform({ action: 'double_click', ref: 'e3' });
  assert.equal((await eventually(log, got => got.dbl !== undefined)).dbl, true, 'double_click produces a trusted dblclick');
  await perform({ action: 'right_click', ref: 'e4' });
  assert.deepEqual((await eventually(log, got => got.ctx !== undefined)).ctx, [true, 2], 'right_click produces a trusted contextmenu with button 2');
  await perform({ action: 'drag', ref: 'e5', toX: 330, toY: await value(view.webContents, 'Math.round(rng.getBoundingClientRect().top + rng.getBoundingClientRect().height / 2)') });
  assert.ok(Number(await eventually(() => value(view.webContents, 'rng.value'), v => Number(v) >= 90)) >= 90, 'dragging a range thumb to its end sets the value');
  await perform({ action: 'drag', ref: 'e6', toRef: 'e7' });
  const dragged = await eventually(log, got => got.up !== undefined);
  assert.equal(dragged.up, 'dst', 'the button is released over the destination element');
  assert.ok(dragged.moves >= 2, 'the pointer moved with the button held');
  const h5 = await Promise.race([perform({ action: 'drag', ref: 'e8', toRef: 'e9' }).then(() => 'settled'), new Promise(resolve => setTimeout(() => resolve('wedged'), 5000))]);
  assert.equal(h5, 'settled', 'a native HTML5 drag cannot wedge the action');
  const h5log = await eventually(log, got => got.h5start !== undefined && got.h5drop !== undefined);
  assert.deepEqual([h5log.h5start, h5log.h5drop], [true, 'h5dst'], 'an HTML5 draggable element starts a drag and drops on the destination');
  await perform({ action: 'click', ref: 'e10' });
  assert.deepEqual(await eventually(() => value(view.webContents, 'submits'), got => got.length === 1), [['f1', 'which=primary']], 'a submit click submits once, with its button as the submitter');
  await perform({ action: 'click', ref: 'e11' });
  assert.equal((await value(view.webContents, 'submits')).length, 1, 'a click the page cancels does not submit');
  await assert.rejects(perform({ action: 'click', ref: 'e12' }), /missing or disabled/);
  assert.equal((await value(view.webContents, 'submits')).length, 1, 'a button in a disabled fieldset does not submit');
  const hidden = await perform({ action: 'select', ref: 'e13', value: 'y' });
  assert.deepEqual(hidden.matched, { by: 'value', value: 'y', label: 'Y' }, 'a hidden native select can still be chosen');
  console.log('PASS: macOS editing commands, punctuation key codes, select, double/right click, mouse and HTML5 drag by ref and coordinates.');
  await view.webContents.loadURL(`${root}/shadow`);
  await bindRefs(view.webContents);
  tab.refs = new Set(['e1', 'e2', 'e3']);
  await perform({ action: 'type', ref: 'e1', text: 'Shadow agent text' });
  await eventuallyEquals(() => value(view.webContents, 'host.shadowRoot.getElementById("ed").textContent'), 'Shadow agent text');
  await perform({ action: 'click', ref: 'e2' });
  await eventuallyEquals(() => value(view.webContents, 'result.textContent'), 'Sent: Shadow agent text');
  await assert.rejects(perform({ action: 'click', ref: 'e3' }), /covered by div#veil/);
  // An overlay inside the same shadow root retargets to the host just like the
  // target does, but the root's own hit test still names it as the cover.
  await view.webContents.executeJavaScript('(() => { const shroud = document.createElement("div"); shroud.id = "shroud"; shroud.style.cssText = "position:fixed;inset:0;background:#dde"; host.shadowRoot.appendChild(shroud); })()');
  await assert.rejects(perform({ action: 'click', ref: 'e1' }), /covered by "div#shroud"/);
  console.log('PASS: type and click by ref reach into an open shadow root, and sibling overlays in the page and the same root are reported as covered.');
  tab.controller = 'human'; tab.epoch++;
  await agent.clear(tab);
  assert.equal(await value(view.webContents, '!!document.getElementById("hermes-workspace-agent-cursor")'), false);
  await assert.rejects(agent.perform(tab, { action: 'click', epoch: 1, ref: 'e2' }, 'fixture-agent'), /human_has_control/);
  console.log('PASS: hidden and visible tab CDP replacement typing, clearing, click, Enter, offscreen submit by ref/selector, real pointer movement/cursor, scrolling, native shortcut isolation, takeover, and unchanged human draft/selection/native focus.');
}).catch(error => { console.error(error.stack); process.exitCode = 1; }).finally(() => {
  // The view is never closed with its window and keeps a CDP debugger attached; app.exit() alone has left the process
  // alive after the last PASS until CI killed the step. quitFixture detaches and destroys it first (and caps teardown).
  app.once('will-quit', () => app.exit(process.exitCode || 0));
  quitFixture(server);
});
app.on('quit', () => { fs.rmSync(temp, { recursive: true, force: true }); });
