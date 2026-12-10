'use strict';
// Computer use walked the way a bot walks it: the real MCP connector over stdio, the app's real
// /v1/computer routes, the real service and helper client, against a scripted desktop. Nothing here
// touches a real screen, app or Accessibility.
//   npm run test:walk-computer
const childProcess = require('node:child_process');
// computer-helper.cjs takes `spawn` when it loads, so the recorder has to be in place first.
const spawned = [];
const realSpawn = childProcess.spawn;
childProcess.spawn = (...args) => { const child = realSpawn(...args); spawned.push({ child, args }); return child; };

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { fakeApp, startConnector, tempConnection } = require('./mcp-stdio-fixture.cjs');
const { computerRoutes } = require('./computer-routes-fixture.cjs');
const { createComputer, createComputerService } = require('../src/computer-helper.cjs');
const { createDesktopApproval } = require('../src/desktop-approval.cjs');
const { createMacPermissionHelp } = require('../src/mac-permissions.cjs');
const { trackedChildCount } = require('../src/child-process-registry.cjs');

const MAC = ['computer', 'computer-v2', 'computer-window-v1', 'computer-launch-v1'];
// A 2x display: the window is 400x300 points, so the helper's capture is 800x600 pixels.
const WINDOW = { x: 100, y: 50, width: 400, height: 300 };
const IMAGE = { width: 800, height: 600 };
const coded = (code, message) => Object.assign(new Error(message), { code });
const inside = (x, y, box) => x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height;

// The platform helper's side of the contract, answering with the codes mac-computer.swift uses.
function fixtureDesktop({ count = 0 } = {}) {
  const state = { generation: 7, quit: false, sent: [] };
  const elements = () => [
    { ref: 'c1', role: 'AXButton', name: 'Submit', x: 300, y: 300, width: 80, height: 30 },
    { ref: 'c2', role: 'AXTextField', name: 'Name', value: '', x: 120, y: 100, width: 200, height: 24 },
    ...Array.from({ length: count }, (_, i) => ({ ref: `c${i + 3}`, role: 'AXRow', name: `Row ${i + 1}`, x: 110, y: 140, width: 300, height: 14 })),
  ];
  const tree = () => ({ generation: state.generation, windowId: 41, window: WINDOW, elements: elements(), truncated: count > 100 });
  const alive = () => { if (state.quit) throw coded('not_found', 'App not found.'); };
  const driver = {
    apps: async () => [{ name: 'Form', bundleId: 'com.example.form', pid: 7 }, { name: '1Password', bundleId: 'com.1password.1password', pid: 8 }],
    launch: async (app, file) => ({ pid: 7, bundleId: 'com.example.form', app, path: file }),
    snapshot: async () => { alive(); return tree(); },
    screenshot: async () => { alive(); return { windowId: 41, image: 'aW1n', imageWidth: IMAGE.width, imageHeight: IMAGE.height, windowX: WINDOW.x, windowY: WINDOW.y, windowWidth: WINDOW.width, windowHeight: WINDOW.height }; },
    menu: async (pid, menuPath) => { alive(); return { items: menuPath.length ? [{ title: 'Save', enabled: true, shortcut: 'cmd+s' }] : [{ title: 'File', enabled: true, submenu: true }] }; },
    act: async (pid, { steps, generation }) => {
      alive();
      if (generation !== undefined && generation !== state.generation && steps.some((step) => step.ref)) throw coded('stale_ref', 'stale_ref: The app changed since your snapshot. Take a fresh snapshot.');
      const results = [];
      for (const step of steps) {
        if (step.ref && !elements().some((element) => element.ref === step.ref)) { results.push({ ok: false, code: 'stale_ref', error: `stale_ref: ${step.ref} is gone or changed since your snapshot.` }); break; }
        if ([['x', 'y'], ['x2', 'y2']].some(([x, y]) => step[x] !== undefined && !inside(step[x], step[y], WINDOW))) { results.push({ ok: false, code: 'wrong_window', error: 'That point is outside the selected window.' }); break; }
        state.sent.push(step);
        const hit = step.x === undefined ? undefined : elements().find((element) => inside(step.x, step.y, element));
        results.push({ ok: true, cursorMoved: false, ...(hit ? { hit: hit.ref } : {}) });
      }
      return { results, ...(results.some((item) => item.ok) ? tree() : {}) };
    },
  };
  return { state, driver };
}

// main.cjs's intParam: the query numbers (since, windowId, maxWidth) reach the service through it.
const intParam = (url, key, min, max) => (url.searchParams.has(key) ? Math.max(min, Math.min(max, Number(url.searchParams.get(key)))) : undefined);

// One fake app plus one real connector. `service` replaces the scripted desktop; `remainingMs`
// overrides the deadline the connector sends, so only the app's side times out.
async function open(t, { service, desktop = fixtureDesktop(), capabilities = MAC, answers, remainingMs, hang = false, replyPadding } = {}) {
  const asked = [];
  const approval = createDesktopApproval(answers
    ? { trusted: () => false, ask: async (name) => { asked.push(name); return answers.shift(); } }
    : { trusted: () => true, ask: async () => true });
  const routes = computerRoutes(service || createComputerService(desktop.driver), { approval, intParam });
  const app = await fakeApp(async (entry, json, res) => {
    if (entry.url === '/v1/status') return json(200, { host: 'mac', capabilities });
    if (hang) return;
    const req = { url: entry.url, method: entry.method, headers: { ...entry.headers, ...(remainingMs ? { 'x-alans-way-remaining-ms': String(remainingMs) } : {}) }, body: entry.body ? JSON.parse(entry.body) : undefined };
    try {
      const reply = await routes.route(req, res);
      if (reply) return json(reply.status, reply.body);
      json(404, { error: 'Not found.' });
    } catch (error) { json(error.status || (error.code === 'stale_ref' ? 409 : 400), { error: error.message, ...(error.code ? { code: error.code } : {}) }); } // main.cjs's catch
  });
  const connection = tempConnection(app); // carries botId, so this connector can never drive in-process
  const connector = startConnector({ connection: connection.file, env: { HERMES_BOT_NAME: '' } });
  await connector.initialize();
  t.after(async () => { await connector.stop(); await app.close(); connection.cleanup(); });
  const call = async (name, args = {}, meta) => {
    const reply = await connector.call(`workspace_computer_${name}`, args, meta, 15000);
    const text = reply.content.map((part) => part.text || '').join('');
    let data; try { data = JSON.parse(text); } catch { data = undefined; }
    return { error: reply.isError === true, text, data, content: reply.content };
  };
  const as = (botId) => (url, method = 'GET', body) => routes.request(url, botId, method, {}, body);
  return { app, connector, call, routes, desktop, asked, as };
}

const snapshotThen = async (w) => (await w.call('snapshot', { pid: 7 })).data.generation;
const helperService = (t, mode, command) => {
  const computer = createComputer({ env: { ...process.env, FAKE_MODE: mode }, command: command || (async (kind) => [process.execPath, path.join(__dirname, 'computer-fake-helper.cjs'), kind]) });
  t.after(() => computer.close());
  return computer.service;
};
const helpersSince = (from) => spawned.slice(from).filter(({ args }) => String(args[1]?.[0]).endsWith('computer-fake-helper.cjs')).map(({ child }) => child);
const exited = (child) => (child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise((resolve) => child.once('exit', resolve)));

// ---- the surface ----------------------------------------------------------

const TOOLS = ['action', 'apps', 'launch', 'menu', 'screenshot', 'snapshot'].map((verb) => `workspace_computer_${verb}`);
const listTools = async (w) => (await w.connector.request('tools/list', {})).result.tools.filter((tool) => tool.name.startsWith('workspace_computer_'));

test('surface: six desktop tools, whatever the host advertises', async (t) => {
  for (const capabilities of [MAC, ['tabs']]) {
    const w = await open(t, { capabilities });
    assert.deepEqual((await listTools(w)).map((tool) => tool.name).sort(), TOOLS);
  }
});

test('surface: a host without computer use refuses every desktop tool before sending input', async (t) => {
  const w = await open(t, { capabilities: ['tabs'] });
  for (const [name, args] of [['apps', {}], ['snapshot', { pid: 7 }], ['screenshot', { pid: 7 }], ['menu', { pid: 7 }], ['action', { pid: 7, action: 'key', key: 'a' }], ['launch', { app: 'Form' }]])
    assert.equal((await w.call(name, args)).error, true, name);
  assert.deepEqual(w.app.log.filter((entry) => entry.url.startsWith('/v1/computer')), []);
});

test('the refusal on such a host says computer use is unavailable', async (t) => {
  const w = await open(t, { capabilities: ['tabs'] });
  const reply = await w.call('apps');
  assert.doesNotMatch(reply.text, /untrusted connectors|in-process/, reply.text);
});

test('surface: launch is refused clearly where the host cannot open apps', async (t) => {
  const w = await open(t, { capabilities: ['computer', 'computer-v2'] });
  assert.match((await w.call('launch', { app: 'Form' })).text, /cannot open apps by name/);
});

// ---- happy paths ----------------------------------------------------------

test('apps and launch: names the host, hides off-limits apps, returns a pid', async (t) => {
  const w = await open(t);
  const apps = (await w.call('apps')).data;
  assert.equal(apps.host, 'mac');
  assert.deepEqual(apps.apps.map((app) => app.name), ['Form']);
  assert.equal((await w.call('launch', { app: 'Form' })).data.pid, 7);
  assert.equal((await w.call('launch', { path: '/tmp/report.pdf' })).data.pid, 7);
  assert.match((await w.call('launch', {})).text, /Give app, path or both/);
});

test('snapshot: whole tree, then unchanged, and menu titles and items', async (t) => {
  const w = await open(t);
  const first = (await w.call('snapshot', { pid: 7 })).data;
  assert.deepEqual(first.elements.map((element) => element.ref), ['c1', 'c2']);
  assert.equal((await w.call('snapshot', { pid: 7, since: first.generation })).data.unchanged, true);
  assert.equal((await w.call('menu', { pid: 7 })).data.items[0].title, 'File');
  assert.equal((await w.call('menu', { pid: 7, path: ['File'] })).data.items[0].title, 'Save');
});

test('2x display: a screenshot pixel maps through the note to the same point snapshot and click use', async (t) => {
  const w = await open(t);
  const tree = (await w.call('snapshot', { pid: 7 })).data;
  const shot = await w.call('screenshot', { pid: 7 });
  assert.equal(shot.content[0].type, 'image');
  const meta = JSON.parse(shot.content[1].text);
  const button = tree.elements[0];
  // The button's centre as the model would see it in the 800x600 image.
  const pixel = { x: (button.x + 40 - WINDOW.x) * 2, y: (button.y + 15 - WINDOW.y) * 2 };
  const point = { x: meta.window.x + pixel.x * meta.window.width / meta.imageWidth, y: meta.window.y + pixel.y * meta.window.height / meta.imageHeight };
  assert.deepEqual(point, { x: button.x + 40, y: button.y + 15 });
  const clicked = await w.call('action', { pid: 7, action: 'click', ...point });
  assert.equal(clicked.data.hit, 'c1', clicked.text);
});

test('every action reaches the helper in its documented shape', async (t) => {
  const w = await open(t);
  const generation = await snapshotThen(w);
  const steps = [
    { action: 'press', ref: 'c1' }, { action: 'type', ref: 'c2', text: 'Ada' }, { action: 'click', x: 130, y: 110 },
    { action: 'double_click', ref: 'c1' }, { action: 'right_click', x: 130, y: 110 }, { action: 'drag', x: 130, y: 110, x2: 200, y2: 200 },
    { action: 'scroll', direction: 'down', amount: 2 }, { action: 'key', key: 'return' }, { action: 'hotkey', keys: 'cmd+s' },
    { action: 'menu', path: ['File', 'Save'] }, { action: 'activate' }, { action: 'select_text', ref: 'c2', text: 'A' },
    { action: 'secondary_action', ref: 'c2', secondaryAction: 'AXConfirm' },
  ];
  for (const step of steps) {
    const reply = await w.call('action', { pid: 7, generation, ...step });
    assert.equal(reply.error, false, `${step.action}: ${reply.text}`);
  }
  assert.deepEqual(w.desktop.state.sent.map((step) => step.action), steps.map((step) => (step.action === 'hotkey' ? 'key' : step.action)));
  assert.deepEqual(w.desktop.state.sent[8], { action: 'key', key: 's', modifiers: ['meta'] });
  const batch = await w.call('action', { pid: 7, generation, action: 'batch', steps: [{ action: 'press', ref: 'c1' }, { action: 'wait', text: 'Submit' }] });
  assert.deepEqual(batch.data.results.map((item) => item.ok), [true, true], batch.text);
});

// ---- failures -------------------------------------------------------------

test('a stale or missing generation is an error and nothing is sent', async (t) => {
  const w = await open(t);
  const generation = await snapshotThen(w);
  w.desktop.state.generation = 8;
  for (const args of [{ action: 'press', ref: 'c1', generation }, { action: 'press', ref: 'c1' }, { action: 'type', ref: 'c9', text: 'x', generation: 8 },
    { action: 'batch', generation, steps: [{ action: 'press', ref: 'c1' }] }]) {
    const reply = await w.call('action', { pid: 7, ...args });
    if (args.action === 'batch') assert.match(reply.text, /stale_ref/);
    else { assert.equal(reply.error, true, reply.text); assert.match(reply.text, /stale_ref.*Take a fresh workspace_computer_snapshot/s); }
  }
  assert.deepEqual(w.desktop.state.sent, []);
});

test('out-of-window coordinates are an error and nothing is sent', async (t) => {
  const w = await open(t);
  await snapshotThen(w);
  for (const step of [{ action: 'click', x: -5, y: 10 }, { action: 'double_click', x: 9999, y: 9999 }, { action: 'right_click', x: 0, y: 0 },
    { action: 'drag', x: 130, y: 110, x2: 5000, y2: 110 }, { action: 'scroll', direction: 'down', x: 1, y: 1 }]) {
    const reply = await w.call('action', { pid: 7, ...step });
    assert.equal(reply.error, true, step.action);
    assert.match(reply.text, /outside the selected window/);
  }
  assert.deepEqual(w.desktop.state.sent, []);
  assert.match((await w.call('action', { pid: 7, action: 'click', x: 'left', y: 1 })).text, /x must be a number/);
});

// The behaviour itself runs in mac-computer.test.cjs (native fixture window-ref), which needs swiftc.
test('the Mac helper answers an outside point with wrong_window, as Linux does', () => {
  const swift = require('node:fs').readFileSync(path.join(__dirname, '../scripts/mac-computer.swift'), 'utf8');
  assert.match(swift, /frame\.contains\(point\) else \{ throw Fail\("wrong_window"/);
});

test('an app that quits between snapshot and action is an error on every tool', async (t) => {
  const w = await open(t);
  const generation = await snapshotThen(w);
  w.desktop.state.quit = true;
  for (const [name, args] of [['action', { pid: 7, action: 'press', ref: 'c1', generation }], ['snapshot', { pid: 7 }], ['screenshot', { pid: 7 }], ['menu', { pid: 7 }]]) {
    const reply = await w.call(name, args);
    assert.equal(reply.error, true, name);
    assert.match(reply.text, /App not found/);
  }
});

test('permission off: Accessibility and Screen Recording refusals are errors that name the setting', async (t) => {
  const refuse = async () => { throw coded('permission', 'Accessibility is off for this program.'); };
  const desktop = fixtureDesktop();
  const service = createMacPermissionHelp({ platform: 'darwin', waitMs: 40, pollMs: 10, systemPreferences: { isTrustedAccessibilityClient: () => false, getMediaAccessStatus: () => 'denied' } })
    .wrap(createComputerService({ ...desktop.driver, apps: refuse, act: refuse, screenshot: async () => { throw coded('permission', 'Screen Recording is off for this program.'); } }));
  const w = await open(t, { service });
  assert.match((await w.call('apps')).text, /Accessibility is off for alans-way-localapp.*Privacy & Security/s);
  assert.match((await w.call('action', { pid: 7, action: 'key', key: 'a' })).text, /Accessibility is off/);
  const shot = await w.call('screenshot', { pid: 7 });
  assert.equal(shot.error, true);
  assert.match(shot.text, /Screen Recording.*Privacy & Security/s);
});

test('a hung helper times out, says an action may have run, and its process is killed', async (t) => {
  const from = spawned.length;
  const w = await open(t, { service: helperService(t, 'hang'), remainingMs: 1500 });
  const action = await w.call('action', { pid: 7, action: 'key', key: 'a' });
  assert.equal(action.error, true);
  assert.match(action.text, /timed out.*may have executed/is);
  const read = await w.call('snapshot', { pid: 7 });
  assert.equal(read.error, true);
  assert.match(read.text, /timed out/i);
  assert.doesNotMatch(read.text, /may have executed/);
  const helpers = helpersSince(from);
  assert.ok(helpers.length >= 2, 'a killed helper is replaced on the next call');
  await Promise.all(helpers.map(exited));
  // The helper is not in the quit registry; the timeout and service.close() are what stop it.
  assert.equal(trackedChildCount(), 0);
});

test('service.close() stops a live helper', async (t) => {
  const from = spawned.length;
  const computer = createComputer({ command: async (kind) => [process.execPath, path.join(__dirname, 'computer-fake-helper.cjs'), kind] });
  await computer.service.snapshot('bot', 7);
  computer.close();
  await Promise.all(helpersSince(from).map(exited));
});

test('a helper that dies mid-action is not replayed and says the action may have run', async (t) => {
  const from = spawned.length;
  const w = await open(t, { service: helperService(t, 'crash-mid-act') });
  const reply = await w.call('action', { pid: 7, action: 'key', key: 'a' });
  assert.equal(reply.error, true);
  assert.match(reply.text, /may have executed/);
  assert.equal(helpersSince(from).length, 1);
});

const MISSING = async () => [path.join(__dirname, 'no-such-helper')];

test('a missing helper is an error', async (t) => {
  const w = await open(t, { service: helperService(t, 'ok', MISSING) });
  for (const [name, args] of [['apps', {}], ['action', { pid: 7, action: 'key', key: 'a' }]]) assert.equal((await w.call(name, args)).error, true, name);
});

test('a helper that never started says nothing was sent', async (t) => {
  const w = await open(t, { service: helperService(t, 'ok', MISSING) });
  const reply = await w.call('action', { pid: 7, action: 'key', key: 'a' });
  assert.doesNotMatch(reply.text, /may have executed/, reply.text);
  assert.match(reply.text, /did not start.*Nothing was sent/s);
});

test('an app that never answers ends the call at the caller deadline', async (t) => {
  const w = await open(t, { hang: true });
  const read = await w.call('apps', {}, { 'alans-way/remainingMs': 1500 });
  assert.equal(read.error, true);
  const action = await w.call('action', { pid: 7, action: 'key', key: 'a' }, { 'alans-way/remainingMs': 1500 });
  assert.match(action.text, /may have executed/);
});

test('a desktop timeout is not reported as a browser failure', async (t) => {
  const w = await open(t, { hang: true });
  const reply = await w.call('action', { pid: 7, action: 'key', key: 'a' }, { 'alans-way/remainingMs': 800 });
  assert.doesNotMatch(reply.text, /browser/i, reply.text);
});

test('a very large tree arrives whole, keeps truncated, and then deltas as unchanged', async (t) => {
  const w = await open(t, { desktop: fixtureDesktop({ count: 20000 }) });
  const reply = await w.call('snapshot', { pid: 7 });
  assert.equal(reply.data.elements.length, 20002);
  assert.equal(reply.data.truncated, true);
  assert.equal((await w.call('snapshot', { pid: 7, since: reply.data.generation, delta: true })).data.unchanged, true);
});

// ---- honesty --------------------------------------------------------------

test('a batch with a failed step is an error that says which step ran', async (t) => {
  const w = await open(t);
  await snapshotThen(w);
  const reply = await w.call('action', { pid: 7, action: 'batch', steps: [{ action: 'click', x: 9999, y: 9999 }] });
  assert.match(reply.text, /outside the selected window/);
  assert.equal(reply.error, true, `isError is ${reply.error}: ${reply.text}`);
  assert.match(reply.data.error, /^Batch failed at step 1 of 1 \(click\).*No step before it ran/s);
  const later = await w.call('action', { pid: 7, action: 'batch', steps: [{ action: 'key', key: 'a' }, { action: 'click', x: 9999, y: 9999 }, { action: 'key', key: 'b' }] });
  assert.equal(later.error, true);
  assert.match(later.data.error, /^Batch failed at step 2 of 3 \(click\).*Step 1 ran; no later step ran/s);
  assert.doesNotMatch(later.data.error, /Nothing was sent/);
  assert.deepEqual(w.desktop.state.sent.map((step) => step.key), ['a'], 'nothing after the failed step');
});

test('a failed single wait does not promise a tree it does not send', async (t) => {
  const w = await open(t);
  const reply = await w.call('action', { pid: 7, action: 'wait', text: 'Saved', timeout: 100 });
  assert.equal(reply.error, true);
  assert.ok(!/tree in this reply/.test(reply.text) || /"elements"/.test(reply.text), reply.text);
});

test('cmd+S sends cmd+s, not cmd+shift+s', async (t) => {
  const w = await open(t);
  await w.call('action', { pid: 7, action: 'hotkey', keys: 'cmd+S' });
  assert.deepEqual(w.desktop.state.sent[0].modifiers, ['meta']);
  await w.call('action', { pid: 7, action: 'key', key: 'S' });
  await w.call('action', { pid: 7, action: 'key', key: 'S', modifiers: ['meta'] });
  await w.call('action', { pid: 7, action: 'hotkey', keys: 'cmd+shift+S' });
  assert.deepEqual(w.desktop.state.sent.slice(1).map((step) => step.modifiers), [['shift'], ['meta'], ['shift', 'meta']]);
});

test('expect_host for another machine refuses the input', async (t) => {
  const w = await open(t);
  const reply = await w.call('action', { pid: 7, action: 'key', key: 'return', expect_host: 'vm' });
  assert.deepEqual(w.desktop.state.sent, [], `sent to a mac host: ${reply.text}`);
  assert.equal(reply.error, true);
  for (const [name, args] of [['action', { pid: 7, action: 'key', key: 'a', host: 'vm' }], ['launch', { app: 'Form', expect_host: 'vm' }], ['snapshot', { pid: 7, host: 'vm' }]])
    assert.match((await w.call(name, args)).text, /^wrong_host: .*Nothing was sent/s, name);
  assert.deepEqual(w.app.log.filter((entry) => entry.url.startsWith('/v1/computer')), [], 'refused before the app was asked');
  // The app refuses too, for a client that reaches its API without this connector.
  for (const [url, body] of [['/v1/computer/7/action', { action: 'key', key: 'a', expect_host: 'vm' }], ['/v1/computer/launch', { app: 'Form', host: 'vm' }]]) {
    const raw = await w.as('raw')(url, 'POST', body);
    assert.deepEqual([raw.status, raw.body.code], [409, 'wrong_host']);
  }
  assert.deepEqual(w.desktop.state.sent, []);
  assert.equal((await w.call('action', { pid: 7, action: 'key', key: 'a', expect_host: 'computer', host: 'computer' })).error, false);
});

test('an unknown argument such as crop is refused, not silently dropped', async (t) => {
  const w = await open(t);
  const reply = await w.call('screenshot', { pid: 7, crop: { x: 0, y: 0, width: 10, height: 10 } });
  assert.equal(reply.error, true, 'the whole window came back instead');
  assert.match(reply.text, /unknown argument "crop"; allowed: pid, windowId, maxWidth/);
  const step = await w.call('action', { pid: 7, action: 'batch', steps: [{ action: 'key', key: 'a', expect_host: 'vm' }] });
  assert.match(step.text, /unknown argument "expect_host" in a batch step; allowed: action, ref/);
  const other = await w.call('action', { pid: 7, action: 'batch', windowId: 41, steps: [{ action: 'key', key: 'a', windowId: 42 }] });
  assert.match(other.text, /unknown argument "windowId" in a batch step/);
  assert.deepEqual(w.desktop.state.sent, []);
});

// The Linux helper's own screenshot path with its capture tools stubbed: a window hanging off the left
// edge, on a box where only a region grab works.
test('a Linux region screenshot reports the rectangle it captured', () => {
  const script = `
import base64, importlib.util, json, sys
spec = importlib.util.spec_from_file_location('vc', sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
seen = []
def scrot(box, cap):
    seen.append(box)
    return bytes.fromhex('ffd8ffc000110800') + bytes([box[3] & 255]) + box[2].to_bytes(2, 'big') + bytes(13)
m.check_app = lambda pid: None
m.agent_desktop = lambda: False
m.best_window = lambda pid: ('1', {'X': '-100', 'Y': '0', 'WIDTH': '400', 'HEIGHT': '200'})
m.magick_capture = m.xwd_capture = lambda *a: None
m.display_size = lambda: (1000, 800)
m.scrot_capture = scrot
reply = m.cmd_shot({'pid': 9})
print(json.dumps({'captured': list(seen[0]), 'reported': [reply[k] for k in ('windowX', 'windowY', 'windowWidth', 'windowHeight')]}))
`;
  const run = childProcess.spawnSync('python3', ['-c', script, path.join(__dirname, '../scripts/vps-computer.py')], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const { captured, reported } = JSON.parse(run.stdout);
  assert.deepEqual(reported, captured);
});

// ---- approval and lease ---------------------------------------------------

test('approval: input and launch ask first, and a denial sends nothing', async (t) => {
  const w = await open(t, { answers: [false] });
  for (const [name, args] of [['action', { pid: 7, action: 'key', key: 'a' }], ['launch', { app: 'Form' }]]) {
    const reply = await w.call(name, args);
    assert.equal(reply.error, true, name);
    assert.match(reply.text, /^desktop_approval_denied: .*Nothing was sent/);
  }
  assert.equal(w.asked.length, 1, 'the denial holds without prompting again');
  assert.deepEqual(w.desktop.state.sent, []);
});

test('approval: reads and screenshots are open to an unapproved agent by design', async (t) => {
  const w = await open(t, { answers: [] });
  for (const name of ['apps', 'snapshot', 'screenshot']) assert.equal((await w.call(name, name === 'apps' ? {} : { pid: 7 })).error, false, name);
  assert.deepEqual(w.asked, []);
});

test('an unapproved agent reading a menu is refused and takes no desktop lease', async (t) => {
  const w = await open(t, { answers: [false, true] });
  assert.match((await w.call('menu', { pid: 7 })).text, /^desktop_approval_denied: /);
  assert.equal((await w.as('second')('/v1/computer/7/menu')).status, 200, 'another agent gets desktop_busy for 20 s');
});

for (const [label, args] of [['succeeds', { action: 'key', key: 'a' }], ['fails', { action: 'press', ref: 'c1' }]]) {
  test(`lease: held while idle for 20 s after an action that ${label}, then free`, async (t) => {
    const w = await open(t);
    let now = 1_000_000;
    t.mock.method(Date, 'now', () => now);
    await w.call('action', { pid: 7, ...args });
    const other = () => w.as('other')('/v1/computer/7/action', 'POST', { action: 'key', key: 'b' });
    const busy = await other();
    assert.equal(busy.status, 409);
    assert.equal(busy.body.retryAfter, 20);
    now += 20001;
    assert.equal((await other()).status, 200);
  });
}
