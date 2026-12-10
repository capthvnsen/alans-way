const { ip: fixtureTailnet, otherIp: fixtureTailnetOther } = require('./tailnet-fixture.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveChatSurface, usableSurfaces, surfaceForBot, matchingHermesProfile, servedHermesProfile, inboxRow, canvasStripTabs, keepBots, plainLine, writePrivateJson, normalizePreferences, coalesce, createSaver, createRetry, hostAllowed } = require('../src/shell-support.cjs');

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shell-support-'));

test('writePrivateJson writes a 0600 file and leaves no temp file behind', () => {
  const root = dir(), file = path.join(root, 'prefs.json');
  writePrivateJson(file, { a: 1 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 1 });
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(root), ['prefs.json']);
});

test('writePrivateJson retries once when the rename hits a transient EPERM', () => {
  const root = dir(), file = path.join(root, 'prefs.json');
  let renames = 0;
  const fsApi = { ...fs, renameSync(from, to) { if (renames++ === 0) throw Object.assign(new Error('locked'), { code: 'EPERM' }); return fs.renameSync(from, to); } };
  writePrivateJson(file, { ok: true }, { fsApi, retryDelayMs: 1 });
  assert.equal(renames, 2);
  assert.deepEqual(fs.readdirSync(root), ['prefs.json']);
});

test('writePrivateJson gives up after one retry, cleans up, and does not retry other errors', () => {
  const root = dir(), file = path.join(root, 'prefs.json');
  let renames = 0;
  const locked = { ...fs, renameSync() { renames++; throw Object.assign(new Error('locked'), { code: 'EPERM' }); } };
  assert.throws(() => writePrivateJson(file, {}, { fsApi: locked, retryDelayMs: 1 }), /locked/);
  assert.equal(renames, 2);
  const full = { ...fs, renameSync() { renames++; throw Object.assign(new Error('full'), { code: 'ENOSPC' }); } };
  renames = 0;
  assert.throws(() => writePrivateJson(file, {}, { fsApi: full }), /full/);
  assert.equal(renames, 1);
  assert.deepEqual(fs.readdirSync(root), [], 'no stray temp files');
});

const defaults = { bots: [], order: [], hidden: [], savedTabs: [], chatWidth: 490, preview: true, previewPos: null, selectedBotId: '', sitePermissions: {}, downloads: [] };
test('normalizePreferences replaces wrong-typed fields with defaults and keeps valid ones', () => {
  const prefs = normalizePreferences({ bots: 'oops', order: { 0: 'a' }, hidden: ['a', 5, null], savedTabs: [{ url: 'https://a.example' }, 7, { url: 3 }],
    chatWidth: '490', preview: 1, previewPos: 'x', selectedBotId: 12, sitePermissions: [], downloads: [null, { id: 'x' }], remoteControl: true }, defaults);
  assert.deepEqual(prefs.bots, []);
  assert.deepEqual(prefs.order, []);
  assert.deepEqual(prefs.hidden, ['a']);
  assert.deepEqual(prefs.savedTabs, [{ url: 'https://a.example' }]);
  assert.equal(prefs.chatWidth, 490);
  assert.equal(prefs.preview, true);
  assert.equal(prefs.previewPos, null);
  assert.equal(prefs.selectedBotId, '');
  assert.deepEqual(prefs.sitePermissions, {});
  assert.deepEqual(prefs.downloads, [{ id: 'x' }]);
  assert.equal(prefs.remoteControl, true, 'unknown keys pass through');
  const good = normalizePreferences({ bots: [{ id: '1', name: 'A' }, null, { name: 'no id' }], previewPos: { x: 1, y: 2 }, chatWidth: 500 }, defaults);
  assert.deepEqual(good.bots, [{ id: '1', name: 'A' }]);
  assert.deepEqual(good.previewPos, { x: 1, y: 2 });
  assert.equal(good.chatWidth, 500);
  assert.deepEqual(normalizePreferences([], defaults), defaults);
  assert.deepEqual(normalizePreferences('nope', defaults), defaults);
});

test('saved local-PDF provenance accepts booleans only, preserving legacy tabs', () => {
  const savedTabs = [undefined, false, true, 'true', 1, null].map(localPdf => ({ url: 'https://example.com/', ...(localPdf === undefined ? {} : { localPdf }) }));
  const prefs = normalizePreferences({ savedTabs }, defaults);
  assert.deepEqual(prefs.savedTabs, [{ url: 'https://example.com/' }, ...[false, true, false, false, false].map(localPdf => ({ url: 'https://example.com/', localPdf }))]);
});

test('createSaver debounces, distinguishes write results, and survives write errors', async () => {
  let data = { n: 1 }, writes = [], failing = false, errors = 0;
  const saver = createSaver({ snapshot: () => data, write: (text) => { if (failing) throw new Error('EPERM'); writes.push(text); }, onError: () => errors++, delayMs: 10 });
  saver.schedule(); saver.schedule(); saver.schedule();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(writes.length, 1, 'three requests coalesce into one write');
  saver.schedule(); await new Promise((r) => setTimeout(r, 40));
  assert.equal(writes.length, 1, 'unchanged data is not rewritten');
  assert.equal(saver.flush(), 'unchanged');
  data = { n: 2 }; failing = true;
  assert.equal(saver.flush(), 'failed'); assert.equal(errors, 1);
  failing = false;
  assert.equal(saver.flush(), 'written', 'a failed write is retried on the next flush');
  assert.equal(writes.length, 2);
  assert.equal(saver.flush(), 'unchanged', 'a successful write is clean');
});

test('coalesce runs an isolated call at once, collapses a burst, and flush runs the rest now', async () => {
  let runs = 0;
  const tick = coalesce(() => runs++, 20);
  tick();
  assert.equal(runs, 1, 'leading edge');
  tick(); tick(); tick();
  assert.equal(runs, 1);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(runs, 2, 'the burst collapses into one trailing run');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(runs, 2, 'no trailing run without a pending call');
  tick(); assert.equal(runs, 3);
  tick(); tick.flush(); assert.equal(runs, 4, 'flush runs the pending call now');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(runs, 4, 'flush consumed the pending call');
});

test('createRetry backs off, caps, retries now, and resets', async () => {
  let runs = 0;
  const retry = createRetry({ run: () => runs++, delays: [5, 10] });
  retry.schedule(); retry.schedule();
  assert.equal(retry.pending, true);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(runs, 1, 'a second schedule while pending does not stack');
  retry.schedule(); retry.now();
  assert.equal(runs, 2); assert.equal(retry.pending, false);
  retry.schedule(); retry.reset();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(runs, 2, 'reset cancels a pending retry');
});

test('hostAllowed accepts only loopback hosts on the listening port', () => {
  for (const value of ['127.0.0.1:9464', 'localhost:9464', 'LOCALHOST:9464', '[::1]:9464']) assert.equal(hostAllowed(value, 9464), true, value);
  for (const value of ['evil.example:9464', '127.0.0.1:9465', '127.0.0.1', 'localhost.evil.example:9464', '127.0.0.1.evil.example:9464', '', undefined, '127.0.0.1:9464, evil.example']) assert.equal(hostAllowed(value, 9464), false, String(value));
});

const { fileUrlMatches, linuxTrayUsable, pollTier, watchChange } = require('../src/shell-support.cjs');

test('fileUrlMatches compares paths, so Chromium and pathToFileURL encodings of odd install paths agree', () => {
  const file = '/Applications/My App%1/~dev/[x]/index.html';
  const { pathToFileURL } = require('node:url');
  for (const href of [pathToFileURL(file).href, 'file:///Applications/My%20App%251/~dev/[x]/index.html', 'file:///Applications/My%20App%251/%7Edev/%5Bx%5D/index.html', `${pathToFileURL(file).href}?a=1#top`])
    assert.equal(fileUrlMatches(href, file), true, href);
  for (const href of ['file:///Applications/My%20App%251/~dev/[x]/other.html', 'file:///etc/hosts', 'http://example.com/index.html', 'file:///Applications/My%20App%251/~dev/%5Bx%5D%2Findex.html', 'nonsense', ''])
    assert.equal(fileUrlMatches(href, file), false, href);
});

test('fileUrlMatches accepts Chromium leaving a stray percent sign unescaped', () => {
  assert.equal(fileUrlMatches("file:///x/a%20b%20%c%20%23d%20%C3%A9&'+~[x]/index.html", "/x/a b %c #d é&'+~[x]/index.html"), true);
});

test('linuxTrayUsable needs a status notifier host on GNOME and trusts other desktops', () => {
  assert.equal(linuxTrayUsable({ desktop: 'ubuntu:GNOME', hasWatcher: false }), false);
  assert.equal(linuxTrayUsable({ desktop: 'GNOME', hasWatcher: true }), true);
  assert.equal(linuxTrayUsable({ desktop: 'KDE', hasWatcher: true }), true);
  assert.equal(linuxTrayUsable({ desktop: 'XFCE', hasWatcher: false }), true);
  assert.equal(linuxTrayUsable({ desktop: '', hasWatcher: false }), true);
});

test('pollTier is hidden when the window is hidden or minimized, idle when unfocused', () => {
  assert.equal(pollTier({ visible: false, minimized: false, focused: true }), 'hidden');
  assert.equal(pollTier({ visible: true, minimized: true, focused: false }), 'hidden');
  assert.equal(pollTier({ visible: true, minimized: false, focused: false }), 'idle');
  assert.equal(pollTier({ visible: true, minimized: false, focused: true }), 'active');
});

test('watchChange reports a stuck page only when nothing changed after the delay', async () => {
  let value = 'a', stuck = 0;
  const unchanged = watchChange({ read: async () => value, delayMs: 10, onStuck: () => stuck++ });
  await unchanged;
  assert.equal(stuck, 1);
  const changing = watchChange({ read: async () => value, delayMs: 10, onStuck: () => stuck++ });
  value = 'b';
  await changing;
  assert.equal(stuck, 1, 'a changed page is left alone');
  await watchChange({ read: async () => { throw new Error('gone'); }, delayMs: 1, onStuck: () => stuck++ });
  assert.equal(stuck, 1, 'a failed read does not reload');
});

test('main.cjs mirrors on in-page navigation, guards the poll-tier send, and names the Linux host', () => {
  const main = fs.readFileSync(path.join(__dirname, '../src/main.cjs'), 'utf8');
  assert.match(main, /'did-navigate-in-page', \(\) => \{[^\n]*scheduleVpsMirror\(\)/);
  assert.match(main, /'did-navigate', \([^)]*\) => \{[^\n]*faviconSeq = \(tab\.faviconSeq \|\| 0\) \+ 1/, 'a full navigation invalidates an in-flight favicon fetch');
  assert.match(main, /function sendToTelegram[\s\S]*?try \{[\s\S]*?mainFrame\.url[\s\S]*?catch/, 'the frame is probed before sending');
  assert.ok(!/telegramView\.webContents\.send\('(workspace:poll-tier|telegram:poll)'/.test(main), 'poll sends go through the guard');
  assert.ok(main.includes('Computer OS: ${HOST_LABEL}'), 'setup review notes name the actual host OS');
  assert.ok(!main.includes('open on my Mac, so add --skip-install and'), 'the Mac wording stays Mac only');
});

test('user-facing strings in the app have no em-dashes', () => {
  for (const file of ['src/main.cjs', 'src/renderer.js', 'scripts/browser-mcp.cjs', 'scripts/vps-browser-host.cjs']) {
    const lines = fs.readFileSync(path.join(__dirname, '..', file), 'utf8').split('\n');
    lines.forEach((line, index) => {
      const code = line.replace(/^\s*\/\/.*$/, '').replace(/\s\/\/ .*$/, '');
      assert.ok(!code.includes('\u2014'), `${file}:${index + 1} has an em-dash`);
    });
  }
});

test('the script path is validated on save and the reason survives the refresh', () => {
  const main = fs.readFileSync(path.join(__dirname, '../src/main.cjs'), 'utf8');
  assert.match(main, /checkScriptPath\(scriptPath\)/);
  assert.match(main, /vpsBrowserError = /);
  assert.match(main, /vpsBrowserError,/);
  const renderer = fs.readFileSync(path.join(__dirname, '../src/renderer.js'), 'utf8');
  assert.match(renderer, /state\.vpsBrowserError/);
});

const { tailscaleSshHost } = require('../src/shell-support.cjs');

test('tailscaleSshHost derives user@tailnet-ip and refuses unusable answers', () => {
  const args = [];
  const run = (file, argv) => { args.push([file, argv]); return `${fixtureTailnet}\n`; };
  assert.equal(tailscaleSshHost({ platform: 'linux', username: 'me', run }), `me@${fixtureTailnet}`);
  assert.deepEqual(args[0][1], ['ip', '-4']);
  // Only a clean IPv4 line counts as the tailnet address.
  for (const out of ['', 'not an ip\n', '999.1.2.3\n', '192.0.2.42 trailing\n', '10.0.0.1\n']) {
    const expected = '';
    assert.equal(tailscaleSshHost({ platform: 'linux', username: 'me', run: () => out }), expected, JSON.stringify(out));
  }
  assert.equal(tailscaleSshHost({ platform: 'linux', username: 'me', run: () => { throw new Error('no cli'); } }), '');
  assert.equal(tailscaleSshHost({ platform: 'linux', username: '', run }), '');
});

test('tailscaleSshHost probes the bundled CLI before PATH', () => {
  const seen = [];
  const run = (file) => { seen.push(file); return `${fixtureTailnet}\n`; };
  assert.equal(tailscaleSshHost({ platform: 'darwin', username: 'me', run, exists: () => true }), `me@${fixtureTailnet}`);
  assert.equal(seen[0], '/Applications/Tailscale.app/Contents/MacOS/Tailscale');
  // With the app bundle missing, the PATH name is tried instead.
  seen.length = 0;
  tailscaleSshHost({ platform: 'darwin', username: 'me', run, exists: () => false });
  assert.deepEqual(seen, ['tailscale']);
  seen.length = 0;
  assert.equal(tailscaleSshHost({ platform: 'win32', username: 'me', programFiles: 'C:\\Program Files', run, exists: () => true }), `me@${fixtureTailnet}`);
  assert.equal(seen[0], 'C:\\Program Files\\Tailscale\\tailscale.exe');
});


test('always-allowed desktop agents stay a list of bot ID strings', () => {
  assert.deepEqual(normalizePreferences({ desktopTrustedBots: 'grok' }, { savedTabs: [], desktopTrustedBots: [] }).desktopTrustedBots, []);
  assert.deepEqual(normalizePreferences({ desktopTrustedBots: ['grok', 5, null] }, { savedTabs: [], desktopTrustedBots: [] }).desktopTrustedBots, ['grok']);
});

test('resolveChatSurface keeps Telegram until Hermes Desktop answers, and an explicit choice always stands', () => {
  for (const status of ['unconfigured', 'checking', 'unreachable']) assert.equal(resolveChatSurface('', status), 'telegram', status);
  for (const status of ['reachable', 'needs-link', 'sign-in', 'ready']) assert.equal(resolveChatSurface('', status), 'hermes-desktop', status);
  assert.equal(resolveChatSurface('telegram', 'ready'), 'telegram');
  assert.equal(resolveChatSurface('hermes-desktop', 'unconfigured'), 'hermes-desktop');
  assert.equal(resolveChatSurface('bogus', 'unconfigured'), 'telegram');
});

test('resolveChatSurface keeps the native chat only while it is configured', () => {
  assert.equal(resolveChatSurface('native', 'unconfigured', true), 'native');
  assert.equal(resolveChatSurface('native', 'ready', true), 'native');
  assert.equal(resolveChatSurface('native', 'unconfigured', false), 'telegram');
  assert.equal(resolveChatSurface('native', 'ready', false), 'hermes-desktop');
  assert.equal(resolveChatSurface('', 'unconfigured', true), 'telegram', 'configuring native chat alone does not switch the surface');
  assert.equal(resolveChatSurface('telegram', 'unconfigured', true), 'telegram');
});

test('surfaceForBot: the bot’s own choice, then the global setting, then the fallback; unusable choices are kept', () => {
  const all = { telegram: true, webapp: true, nativeConfigured: true, webappStatus: 'ready' };
  assert.deepEqual(usableSurfaces(all), ['telegram', 'hermes-desktop', 'native']);
  assert.deepEqual(usableSurfaces({ telegram: false, webapp: true }), ['hermes-desktop']);
  assert.equal(surfaceForBot('native', 'telegram', all), 'native', 'per-bot choice wins');
  assert.equal(surfaceForBot(undefined, 'native', all), 'native', 'no choice: the global setting');
  assert.equal(surfaceForBot(undefined, '', all), 'hermes-desktop', 'no setting: resolveChatSurface');
  assert.equal(surfaceForBot(undefined, '', { ...all, webappStatus: 'unreachable' }), 'telegram');
  const choices = { 1: 'native' };
  assert.equal(surfaceForBot(choices[1], 'hermes-desktop', { ...all, nativeConfigured: false }), 'hermes-desktop', 'unusable choice falls back');
  assert.deepEqual(choices, { 1: 'native' }, 'and is not erased');
  assert.equal(surfaceForBot('telegram', '', { telegram: false, webapp: true, nativeConfigured: true }), 'hermes-desktop', 'the built-in row never shows Telegram');
  assert.equal(surfaceForBot(undefined, 'native', { telegram: false, webapp: true, nativeConfigured: true }), 'native');
  assert.equal(surfaceForBot(undefined, '', { telegram: false, nativeConfigured: true }), 'native');
  assert.equal(surfaceForBot(undefined, 'hermes-desktop', { telegram: true, webapp: false, webappStatus: 'ready' }), 'telegram', 'an unlinked bot never inherits another profile through the global Hermes choice');
  assert.equal(surfaceForBot('hermes-desktop', '', { telegram: true, webapp: false, webappStatus: 'ready' }), 'telegram', 'even a stale per-bot Hermes choice is unusable without a link');
  assert.equal(surfaceForBot(undefined, 'hermes-desktop', { telegram: true, webapp: false, webappStatus: 'unconfigured' }), 'telegram', 'a stored link alone does not open Hermes without its address');
  assert.equal(surfaceForBot(undefined, 'hermes-desktop', { telegram: true, webapp: false, webappLinked: true, webappStatus: 'unconfigured' }), 'hermes-desktop', 'a linked bot can open the global Hermes help before its address works');
  assert.equal(surfaceForBot(undefined, 'hermes-desktop', { telegram: true, webapp: true, webappStatus: 'unreachable' }), 'hermes-desktop', 'a linked bot can still open the Hermes help surface');
});

test('Hermes profile auto-match: normalized names, one leading gb-, and exactly one candidate', () => {
  const profiles = ['default', 'gb-family-dental', 'gb-netty', 'gb-f4f', 'gb-personal'];
  assert.equal(matchingHermesProfile('Family Dental', profiles), 'gb-family-dental');
  assert.equal(matchingHermesProfile('Netty!', profiles), 'gb-netty');
  assert.equal(matchingHermesProfile('F4F', profiles), 'gb-f4f');
  assert.equal(matchingHermesProfile('Personal', profiles), 'gb-personal');
  assert.equal(matchingHermesProfile('Missing', profiles), '');
  assert.equal(matchingHermesProfile('Family Dental', ['gb-family-dental', 'family dental']), '', 'two normalized candidates stay unlinked');
  assert.equal(matchingHermesProfile('', profiles), '');
  assert.equal(matchingHermesProfile('Family Dental', null), '');
});

test('a stored Hermes profile is honored only while the served set is unknown or contains it', () => {
  assert.equal(servedHermesProfile('gb-netty', null), 'gb-netty', 'older and single-profile gateways do not report a served set');
  assert.equal(servedHermesProfile('gb-netty', ['default', 'gb-netty']), 'gb-netty');
  assert.equal(servedHermesProfile('gb-netty', ['default', 'gb-family-dental']), '', 'never fall back to another served profile');
  assert.equal(servedHermesProfile('', ['default']), '');
});

test('inboxRow: one set of flags per gateway row; unread and previews stay with their own gateway', () => {
  const gateways = ['telegram', 'hermes-desktop', 'native'];
  assert.deepEqual(inboxRow({ bot: { unread: 2 }, surface: 'telegram', gateways, native: { unread: false, waiting: false, preview: 'hi' } }), { surface: 'telegram', gateways, rows: {
    telegram: { unread: true, waiting: false, preview: '' }, 'hermes-desktop': { unread: false, waiting: false, preview: '' }, native: { unread: false, waiting: false, preview: 'hi' } } });
  const nativeOnly = inboxRow({ bot: { unread: 0 }, surface: 'native', native: { unread: true, waiting: true, preview: 'hi' } }).rows;
  assert.deepEqual(nativeOnly.native, { unread: true, waiting: true, preview: 'hi' });
  assert.deepEqual(nativeOnly.telegram, { unread: false, waiting: false, preview: '' }, 'native activity is not Telegram activity');
  const handback = inboxRow({ bot: undefined, surface: 'hermes-desktop', native: null, handback: true }).rows;
  for (const gateway of gateways) assert.equal(handback[gateway].waiting, true, `a handed-back tab waits on every row: ${gateway}`);
  assert.equal(inboxRow({ bot: {}, surface: 'native', native: null }).rows.native.unread, false);
});

test('canvasStripTabs: four permanent tabs, with Bot settings and Cron jobs together only while one is open', () => {
  assert.deepEqual(canvasStripTabs('browser', false), ['browser', 'screen', 'terminal']);
  assert.deepEqual(canvasStripTabs('browser', true), ['browser', 'screen', 'terminal', 'artifacts']);
  assert.deepEqual(canvasStripTabs('artifacts', true), ['browser', 'screen', 'terminal', 'artifacts']);
  assert.deepEqual(canvasStripTabs('cron', true), ['browser', 'screen', 'terminal', 'artifacts', 'settings', 'cron']);
  assert.deepEqual(canvasStripTabs('settings', true), ['browser', 'screen', 'terminal', 'artifacts', 'settings', 'cron']);
  assert.deepEqual(canvasStripTabs('screen', true), ['browser', 'screen', 'terminal', 'artifacts'], 'switching away drops the temporary tab');
  assert.deepEqual(canvasStripTabs('cron', false), ['browser', 'screen', 'terminal'], 'a page tab needs Hermes Desktop');
  assert.ok(!canvasStripTabs('chat', true).includes('chat'), 'Side chat is gone');
  assert.ok(!canvasStripTabs('terminal', true).includes('chat'));
});

test('keepBots drops removed bots and keeps the built-in row; plainLine flattens markdown', () => {
  assert.deepEqual(keepBots({ 1: 'native', 2: 'telegram', hermes: 'native' }, ['2']), { 2: 'telegram', hermes: 'native' });
  assert.deepEqual(keepBots(undefined, []), {});
  assert.equal(plainLine('## Result\n\n- **item** a\n\n| k | v |\n|---|---|\n| x | 1 |\n\n```js\nconsole.log(1);\n```\nSee [docs](https://x.y)'), 'Result - item a k v x 1 See docs');
  assert.equal(plainLine('::card{title="x"}\nDone.'), 'Done.');
  assert.equal(plainLine('a'.repeat(300)).length, 120);
});

test('a queued task that never settles is released at its deadline and the next task runs', { timeout: 3000 }, async () => {
  const { queueWithDeadline } = require('../src/shell-support.cjs');
  let queue = Promise.resolve(), timedOut = 0;
  const first = queueWithDeadline(queue, () => new Promise(() => {}), 30, () => { timedOut++; });
  queue = first.tail;
  const second = queueWithDeadline(queue, async () => 'ran', 30);
  queue = second.tail;
  await assert.rejects(first.work, (error) => error.status === 503 && /did not answer/.test(error.message));
  assert.equal(await second.work, 'ran');
  assert.equal(timedOut, 1);
  // An ordinary failure still reaches its caller and does not fire the deadline hook.
  const failed = queueWithDeadline(queue, async () => { throw Object.assign(new Error('boom'), { status: 409 }); }, 1000, () => { timedOut++; });
  await assert.rejects(failed.work, { status: 409 });
  assert.equal(timedOut, 1);
});

test('tailscaleSshHostAsync resolves non-blocking without execFileSync', async () => {
  const { tailscaleSshHostAsync } = require('../src/shell-support.cjs');
  const seen = [];
  const run = async (file, argv) => { seen.push([file, argv]); return `${fixtureTailnet}\n`; };
  assert.equal(await tailscaleSshHostAsync({ platform: 'darwin', username: 'me', run, exists: () => true }), `me@${fixtureTailnet}`);
  assert.deepEqual(seen[0], ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', ['ip', '-4']]);
  assert.equal(await tailscaleSshHostAsync({ platform: 'linux', username: 'me', run: async () => { throw new Error('missing'); } }), '');
  assert.equal(await tailscaleSshHostAsync({ platform: 'linux', username: '', run }), '');
});

test('an embedded Hermes Desktop pop-out becomes a window only for an http(s) address on its own origin', () => {
  const { sameOriginWindow } = require('../src/shell-support.cjs');
  const origin = 'https://hermes.example.ts.net:8443';
  assert.equal(sameOriginWindow(`${origin}/?win=secondary&profile=default&hello=1#/abc`, origin), true, 'a session pop-out');
  assert.equal(sameOriginWindow(`${origin}/webapp/window#channel=x&route=%2F`, origin), true, 'the launch-link window');
  assert.equal(sameOriginWindow('https://hermes.example.ts.net:9443/', origin), false, 'another port');
  assert.equal(sameOriginWindow('http://hermes.example.ts.net:8443/', origin), false, 'another scheme');
  assert.equal(sameOriginWindow('https://evil.example/', origin), false);
  assert.equal(sameOriginWindow('about:blank', origin), false);
  assert.equal(sameOriginWindow('javascript:alert(1)', origin), false);
  assert.equal(sameOriginWindow('not a url', origin), false);
  assert.equal(sameOriginWindow(undefined, origin), false);
});
