// Real main, preload and renderer: the Canvas tab strip, its per-bot memory, and Bot settings / Cron jobs opened from the bot's name in the chat header.
// Run: npm run test:canvas-tabs   (CANVAS_SHOTS=<dir> also saves screenshots)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { app, BrowserWindow, Menu, session, webContents } = require('electron');
const { prepareFixture, quitFixture } = require('./electron-fixture.cjs');

const profile = process.env.HERMES_TEST_PROFILE;
prepareFixture(profile);
process.env.HERMES_WORKSPACE_ALLOW_LOOPBACK = '1';
const until = async (read, why, ms = 15000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out: ${why}`);
    await new Promise(resolve => setTimeout(resolve, 40));
  }
};

const listen = (handler) => new Promise(resolve => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => resolve(s)); });

(async () => {
  // Stand-ins for Hermes Desktop: one signs in with cookies, one only through a one-use link.
  let statusUp = true;
  const server = await listen((req, res) => {
    const url = new URL(req.url, 'http://canvas.fixture');
    if (url.pathname === '/api/status') { res.writeHead(statusUp ? 200 : 502, { 'Content-Type': 'application/json' }); return res.end(statusUp ? '{"version":"0.23.0","gateway_shared_with":["default","gb-alan","gb-scout"]}' : '{}'); }
    if (url.pathname === '/' && !/webapp-login/.test(req.headers.cookie || '')) { res.writeHead(302, { Location: `/login?next=${encodeURIComponent(url.pathname + url.search)}` }); return res.end(); }
    res.setHeader('Content-Type', 'text/html'); res.end(`<!doctype html><title>${url.pathname === '/login' ? 'Sign in' : 'Hermes Desktop'}</title><body style="color:#ddd;font:20px system-ui">Hermes Desktop stand-in</body>`);
  });
  // A loopback host without sign-in, as reached through an SSH tunnel: the launch link leaves a credential in sessionStorage, as Hermes does.
  const privateKey = 'hermes.webapp.session.v1:["origin",""]';
  const privateServer = await listen((req, res) => {
    if (req.url === '/api/status') { res.setHeader('Content-Type', 'application/json'); return res.end('{"version":"0.23.0","auth_required":false,"gateway_shared_with":["default","gb-alan","gb-scout"]}'); }
    res.setHeader('Content-Type', 'text/html');
    if (req.url.startsWith('/webapp/launch')) return res.end(`<script>if (location.hash) { const params = new URLSearchParams(location.hash.slice(1)); sessionStorage.setItem(${JSON.stringify(privateKey)}, 'K'.repeat(43)); const target = new URL('/', location.origin); target.search = params.get('query') || ''; location.replace(target.href); }</script>`);
    res.end(`<!doctype html><script>document.title = sessionStorage.getItem(${JSON.stringify(privateKey)}) ? 'Hermes Desktop' : 'No link'</script>`);
  });
  const address = `http://127.0.0.1:${server.address().port}/`;
  const pageUrl = (base, profile, hash) => `${base}?profile=${profile}${hash}`;
  const prefsFile = path.join(profile, 'preferences.json');
  fs.writeFileSync(prefsFile, JSON.stringify({ onboarded: true, preview: false,
    bots: [{ id: '1001', isBot: true, name: 'Alan' }, { id: '1002', isBot: true, name: 'Scout' }], selectedBotId: '1001',
    // A tab the app no longer has (Side chat) must be ignored, not strand the bot on a missing view.
    canvasTabs: { 1002: 'chat' } }));
  require('../src/main.cjs');

  const win = await until(() => BrowserWindow.getAllWindows()[0], 'workspace window');
  const shell = win.webContents;
  await until(() => !shell.isLoading() && shell.getURL().endsWith('index.html'), 'workspace page');
  const run = (expression) => shell.executeJavaScript(expression).catch(error => { throw new Error(`${expression}: ${error.message}`); });
  const shots = process.env.CANVAS_SHOTS;
  const shot = async (name, width) => {
    if (!shots) return;
    win.setSize(width, 820); await new Promise(resolve => setTimeout(resolve, 600));
    // capturePage sees only the shell page; the VM live view is its own native view, saved alongside.
    fs.writeFileSync(path.join(shots, `${name}-${width}.png`), (await shell.capturePage()).toPNG());
    const native = name === 'screen' ? webContents.getAllWebContents().find(item => item.getURL().endsWith('remote.html')) : name === 'cron' ? canvasView() : null;
    // shortcut: native views may refuse capture (no Screen Recording permission); the shell shot still lands.
    const image = await native?.capturePage().catch(error => console.warn(`no ${name} view shot: ${error.message}`));
    if (image) fs.writeFileSync(path.join(shots, `${name}-${width}-${name === 'cron' ? 'canvas' : 'vm'}-view.png`), image.toPNG());
  };
  // No label is cut at the strip's edge at any supported width (the window's minimum is 1120, so 1024 is that too).
  const stripFits = async (why) => {
    const size = win.getSize();
    for (const width of [1024, 1120, 1280, 1600]) {
      win.setSize(width, size[1]); await new Promise(resolve => setTimeout(resolve, 400));
      const cut = await run(`(() => { const strip = document.getElementById('canvas-tabs'), box = strip.getBoundingClientRect(); return [strip.scrollWidth > strip.clientWidth + 1 ? 'scrolls' : '', ...[...strip.children].filter(b => !b.hidden).map(b => { const r = b.getBoundingClientRect(); return r.left < box.left - 1 || r.right > box.right + 1 ? b.dataset.canvas + ' is cut at the edge' : b.scrollWidth > b.clientWidth + 1 && getComputedStyle(b).textOverflow !== 'ellipsis' ? b.dataset.canvas + ' is clipped without an ellipsis' : ''; })].filter(Boolean).join(', '); })()`);
      assert.equal(cut, '', `${why} at ${width}px`);
    }
    win.setSize(...size); await new Promise(resolve => setTimeout(resolve, 300));
  };
  const state = () => run('workspace.getState()');
  // The pinned tabs are the canvas views other than the browser; on the browser, a page tab (or the New tab placeholder) is the selected one.
  const selected = async () => (await run(`[...document.querySelectorAll('#canvas-tabs [role=tab]')].filter(b => b.getAttribute('aria-selected') === 'true').map(b => b.dataset.canvas).join()`))
    || ((await state()).canvasTab === 'browser' && await run(`!!document.querySelector('#tabs .tab.active [role=tab][aria-selected=true]')`) ? 'browser' : '');
  const showing = async (tab) => {
    await until(async () => (await selected()) === tab, `${tab} tab selected`);
    assert.equal((await state()).activeTabId === 'vps', tab === 'screen', `${tab} drives the canvas`);
    if (tab === 'browser') {
      assert.equal(await run(`[...document.querySelectorAll('#canvas-tabs [role=tab]')].some(b => b.getAttribute('aria-selected') === 'true')`), false, 'no pinned tab is selected on the browser');
      assert.equal(await run(`document.querySelector('#tabs .tab.active [role=tab]').tabIndex`), 0, 'the active page tab is the Tab stop');
    } else assert.equal(await run(`document.getElementById('canvas-${tab}').tabIndex`), 0, 'only the selected tab is in the Tab order');
  };
  const goBrowser = () => run(`workspace.command('canvas-tab', { tab: 'browser' })`);
  const visible = () => run(`[...document.querySelectorAll('#canvas-tabs [role=tab]')].filter(b => !b.hidden).map(b => b.dataset.canvas).join()`);
  const canvasView = () => webContents.getAllWebContents().find(item => !item.isDestroyed() && item.session === session.fromPartition('persist:hermes-webapp') && item.getURL().includes('#/'));
  const pick = (id) => run(`workspace.command('open-bot', { id: '${id}' })`);
  const name = `document.getElementById('chat-name')`;
  // The name opens the header menu; its Bot settings and Cron jobs entries open the pages.
  const openPage = async (page = 'settings') => { await run(`${name}.click()`); await run(`document.querySelector('#chat-menu [data-page="${page}"]').click()`); };
  const rowIcons = () => run(`document.querySelectorAll('.bot-tool, .bot-row [data-tool]').length`);
  const nameOpens = (expected) => until(async () => (await run(`!${name}.disabled`)) === expected, `the name ${expected ? 'opens' : 'does not open'} pages`);
  const saved = () => JSON.parse(fs.readFileSync(prefsFile, 'utf8'));

  await showing('browser');
  await shot('browser', 1440); await shot('browser', 1120);

  // Click: Alan moves to his screen.
  await run(`document.getElementById('canvas-screen').click()`);
  await showing('screen');
  const remotePage = await until(() => webContents.getAllWebContents().find(item => item.getURL().endsWith('remote.html')), 'remote view');
  await until(async () => (await remotePage.executeJavaScript(`document.getElementById('remote-hint').textContent`)) === 'Not connected', 'no VM: no Take control hint');
  await shot('screen', 1440); await shot('screen', 1120);

  // The canvas follows the bot: Scout has no choice yet and inherits the view;
  // set Scout to Browser, then each bot gets its own tab back.
  await pick('1002'); await showing('screen');
  await goBrowser(); await showing('browser');
  await pick('1001'); await showing('screen');
  await pick('1002'); await showing('browser');

  // Keyboard: arrow keys on the strip, and the View menu accelerators from anywhere.
  await run(`document.getElementById('canvas-screen').focus(); document.getElementById('canvas-screen').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
  await showing('terminal');
  assert.equal(await run('document.activeElement.id'), 'canvas-terminal', 'focus follows the arrow');
  await run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))`);
  await showing('screen');
  await goBrowser(); await showing('browser');
  const menu = Menu.getApplicationMenu();
  assert.equal(menu.getMenuItemById('canvas-screen').accelerator, 'CmdOrCtrl+2');
  menu.getMenuItemById('canvas-screen').click(); await showing('screen');
  menu.getMenuItemById('canvas-browser').click(); await showing('browser');
  menu.getMenuItemById('canvas-screen').click(); await showing('screen');

  // Choices are saved per bot, so they survive a restart.
  await until(() => saved().canvasTabs?.['1002'] === 'screen' && saved().canvasTabs?.['1001'] === 'screen', 'choices saved');
  menu.getMenuItemById('canvas-browser').click(); await showing('browser');
  await until(() => saved().canvasTabs?.['1002'] === 'browser', 'browser choice saved');

  // ⌘1/⌘2 with the browser pane collapsed reopen it.
  await run(`workspace.command('settings', { showBrowser: false })`);
  await until(async () => (await state()).showBrowser === false, 'pane collapsed');
  menu.getMenuItemById('canvas-screen').click(); await showing('screen');
  await until(async () => (await state()).showBrowser === true && saved().showBrowser === true, '⌘2 reopens the pane');
  await run(`workspace.command('settings', { showBrowser: false })`);
  menu.getMenuItemById('canvas-browser').click(); await showing('browser');
  await until(async () => (await state()).showBrowser === true, '⌘1 reopens the pane');

  // Without a Hermes Desktop address the strip is the four permanent tabs minus Artifacts, and no row has Cron or Settings icons.
  assert.equal(await visible(), 'screen,terminal');
  assert.equal(await run(`${name}.tagName + ${name}.disabled + ${name}.hasAttribute('aria-label') + getComputedStyle(${name}.querySelector('.chat-chevron')).display`), 'BUTTONtruefalsenone', 'no Hermes Desktop: the name is plain text with no chevron');
  assert.equal(await rowIcons(), 0, 'and no icons on the rows');
  assert.equal(await run(`document.getElementById('canvas-chat')`), null, 'Side chat has no tab');
  for (const gone of ['canvas-chat', 'canvas-cron', 'canvas-settings']) assert.equal(menu.getMenuItemById(gone), null, `${gone} has no menu item or shortcut`);
  await run(`workspace.command('canvas-tab', { tab: 'cron' })`); await new Promise(resolve => setTimeout(resolve, 300));
  await showing('browser');
  await run(`workspace.command('canvas-tab', { tab: 'chat' })`); await showing('browser');
  await run(`workspace.command('canvas-tab', { tab: 'nonsense' })`); await showing('browser');

  // With one, they appear and load its pages in a Canvas view that shares the sign-in cookie.
  await session.fromPartition('persist:hermes-webapp').cookies.set({ url: address, name: 'webapp-login', value: 'yes' });
  await run(`workspace.command('settings', { hermesWebappUrl: ${JSON.stringify(address)}, chatSurface: 'telegram' })`);
  await until(async () => (await visible()) === 'screen,terminal,artifacts', 'Artifacts shown; Cron jobs and Bot settings stay off the strip');
  await stripFits('four tabs');
  // The bot's name in the chat header becomes a button; its chevron shows on hover.
  await pick('1001'); await showing('screen'); await goBrowser(); await showing('browser');
  await nameOpens(true);
  assert.equal(await run(`${name}.getAttribute('aria-label')`), 'Alan menu');
  assert.equal(await rowIcons(), 0, 'no icons on the rows');
  assert.equal(await run(`getComputedStyle(${name}.querySelector('.chat-chevron')).visibility`), 'hidden');
  const at = await run(`(() => { const r = ${name}.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`);
  shell.sendInputEvent({ type: 'mouseMove', x: at.x, y: at.y });
  await until(async () => (await run(`getComputedStyle(${name}.querySelector('.chat-chevron')).visibility`)) === 'visible', 'chevron on hover');
  // Its menu lists the gateways, a divider, then Bot settings and Cron jobs; choosing Bot settings opens it, and Cron jobs joins it in the strip.
  await run(`${name}.click()`);
  assert.equal(await run(`${name}.getAttribute('aria-expanded')`), 'true');
  assert.deepEqual(await run(`[...document.querySelectorAll('#chat-menu > *')].map(n => n.getAttribute('role') + ':' + n.textContent.replace('✓', '').trim())`), ['menuitemradio:Telegram', 'menuitemradio:Hermes', 'separator:', 'menuitem:Bot settings', 'menuitem:Cron jobs']);
  await run(`document.querySelector('#chat-menu [data-page="settings"]').click()`); await showing('settings');
  assert.equal(await visible(), 'screen,terminal,artifacts,settings,cron');
  assert.equal(await run(`${name}.getAttribute('aria-expanded')`), 'false', 'choosing an entry closes the menu');
  await stripFits('six tabs');
  await run(`document.getElementById('canvas-cron').click()`); await showing('cron');
  assert.equal(await visible(), 'screen,terminal,artifacts,settings,cron', 'both stay while either is open');
  const view = await until(canvasView, 'canvas view');
  await until(() => view.getURL() === pageUrl(address, 'gb-alan', '#/cron') && !view.isLoading(), 'cron page');
  assert.equal(await view.executeJavaScript('document.title'), 'Hermes Desktop', 'signed in by the shared cookie');
  await shot('cron', 1440); await shot('cron', 1120);
  assert.equal(await view.executeJavaScript('typeof workspace'), 'undefined', 'no Workspace bridge in the Canvas view');
  assert.equal(await run(`document.getElementById('home').classList.contains('hidden') && document.getElementById('browser-toolbar').classList.contains('hidden')`), true, 'the page replaces home and the toolbar');
  const slot = await run(`document.getElementById('browser-slot').getBoundingClientRect().width`);
  await until(async () => Math.abs(await view.executeJavaScript('innerWidth') - slot) <= 2, 'view fits the canvas');
  await view.executeJavaScript('window.kept = 1');
  // ⌘4 shows Artifacts; Bot settings and Cron jobs both leave the strip.
  assert.equal(menu.getMenuItemById('canvas-artifacts').accelerator, 'CmdOrCtrl+4');
  menu.getMenuItemById('canvas-artifacts').click(); await showing('artifacts');
  await until(() => view.getURL() === pageUrl(address, 'gb-alan', '#/artifacts'), '#/artifacts');
  assert.equal(await visible(), 'screen,terminal,artifacts', 'switching to a permanent tab drops both');
  assert.equal(await view.executeJavaScript('window.kept'), 1, 'switching pages does not reload Hermes Desktop');
  assert.equal(canvasView(), view, 'one Canvas view serves every page');
  // Clicking the name again returns to the tab that was open before.
  await openPage(); await showing('settings');
  await openPage(); await showing('artifacts');
  assert.equal(await visible(), 'screen,terminal,artifacts');
  // Scout: his own name opens his Bot settings, remembered for him.
  await pick('1002'); await until(async () => (await state()).selectedBotId === '1002', 'Scout selected'); await nameOpens(true);
  assert.equal(await run(`${name}.getAttribute('aria-label')`), 'Scout menu');
  await openPage(); await showing('settings'); await until(() => view.getURL() === pageUrl(address, 'gb-scout', '#/settings'), '#/settings');
  await view.executeJavaScript('window.kept = 1');
  await until(() => saved().canvasTabs?.['1002'] === 'settings', 'the page tab is remembered for Scout');
  // Arrow keys cross the visible tabs, including the two pages; reaching a permanent tab removes both.
  await run(`document.getElementById('canvas-artifacts').focus(); document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))`);
  await showing('cron');
  await run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))`);
  await showing('settings');
  await run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))`);
  await showing('artifacts'); assert.equal(await visible(), 'screen,terminal,artifacts');
  // Hermes Desktop closes its Cron overlay by navigating; picking the tab again reopens it.
  await openPage(); await run(`document.getElementById('canvas-cron').click()`); await showing('cron');
  await view.executeJavaScript(`location.hash = '#/'`);
  await until(() => view.getURL() === pageUrl(address, 'gb-scout', '#/'), 'overlay closed');
  await run(`document.getElementById('canvas-cron').click()`);
  await until(() => view.getURL() === pageUrl(address, 'gb-scout', '#/cron'), 'cron reopened');
  assert.equal(await view.executeJavaScript('window.kept'), 1);

  // Page tabs are remembered per bot like the others.
  await pick('1001'); await showing('artifacts');
  assert.equal(await visible(), 'screen,terminal,artifacts');
  await pick('1002'); await showing('cron');
  assert.equal(await visible(), 'screen,terminal,artifacts,settings,cron');
  await until(() => view.getURL() === pageUrl(address, 'gb-scout', '#/cron'), 'cron again');

  // If Hermes Desktop goes away the canvas falls back to Browser but keeps the choice.
  statusUp = false; await run(`workspace.command('webapp-retry')`);
  await showing('browser');
  assert.equal(await visible(), 'screen,terminal');
  await nameOpens(true);
  await run(`${name}.click()`);
  assert.deepEqual(await run(`[...document.querySelectorAll('#chat-menu [role^=menuitem]')].map(n => n.dataset.gateway || n.dataset.page)`), ['telegram', 'hermes-desktop'], 'no reachable pages: the gateways stay, the page entries go');
  await run(`${name}.click()`);
  assert.equal(saved().canvasTabs['1002'], 'cron');
  statusUp = true; await run(`workspace.command('webapp-retry')`);
  await showing('cron');

  // A host without sign-in has no page tabs until its one-use link is open in the chat view, then they share that credential.
  const privateAddress = `http://127.0.0.1:${privateServer.address().port}/`;
  await run(`workspace.command('settings', { hermesWebappUrl: ${JSON.stringify(privateAddress)} })`);
  await until(async () => (await state()).webappStatus === 'needs-link', 'private host checked');
  await showing('browser');
  assert.equal(await visible(), 'screen,terminal');
  assert.equal(canvasView(), undefined, 'the old host’s Canvas view is closed');
  await run(`workspace.command('webapp-link', { url: 'http://127.0.0.1:9120/webapp/launch#ticket=${'T'.repeat(43)}' })`);
  // Scout was left on Cron jobs, so both page tabs are back with him.
  await until(async () => (await visible()) === 'screen,terminal,artifacts,settings,cron', 'pages after the link');
  await nameOpens(true);
  await run(`document.getElementById('canvas-cron').click()`); await showing('cron');
  const linked = await until(canvasView, 'private canvas view');
  await until(() => linked.getURL() === pageUrl(privateAddress, 'gb-scout', '#/cron') && !linked.isLoading(), 'private cron page');
  assert.equal(await linked.executeJavaScript('document.title'), 'Hermes Desktop', 'the Canvas view got the link’s credential');
  assert.equal(await linked.executeJavaScript('typeof workspace'), 'undefined', 'no Workspace bridge in the Canvas view');
  assert.equal(JSON.stringify(saved()).includes('K'.repeat(43)), false, 'the credential is never saved');
  console.log('PASS canvas tabs: click, per-bot memory, arrow keys, ⌘1–⌘4, collapsed pane, Bot settings and Cron jobs from the chat header name with two temporary tabs, Hermes Desktop pages (cookie and one-use-link hosts), saved preferences.');
  server.close(); privateServer.close();
  quitFixture();
// app.quit() would exit 0 and hide the failure.
})().catch((error) => { console.error(error); app.exit(1); });
