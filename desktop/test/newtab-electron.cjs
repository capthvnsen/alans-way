// Run: npx electron test/newtab-electron.cjs
// Uses an isolated profile and a localhost page. No Telegram sign-in required.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { app, BrowserWindow, webContents, session, nativeImage } = require('electron');
const profile = process.env.HERMES_TEST_PROFILE || fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-workspace-newtab-'));
const { prepareFixture, quitFixture } = require('./electron-fixture.cjs');
prepareFixture(profile);
// A finished first-run wizard; the wizard otherwise stands in for the empty state.
fs.writeFileSync(path.join(profile, 'preferences.json'), JSON.stringify({ onboarded: true, preview: false,
  bots: [{ id: '4242', isBot: true, name: 'Scout' }, { id: '5151', isBot: true, name: 'Other' }], selectedBotId: '4242' }));
require('../src/main.cjs');
const waitFor = async (read, predicate, timeout = 12000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await read(); if (predicate(value)) return value; await new Promise(r => setTimeout(r, 50)); }
  throw new Error('Timed out waiting for new-tab state.');
};
let server;
app.whenReady().then(async () => {
  const win = await waitFor(() => BrowserWindow.getAllWindows()[0], win => !!win);
  const wc = win.webContents;
  const telegram = webContents.getAllWebContents().find(item => item.session === session.fromPartition('persist:telegram'));
  if (telegram) { telegram.stop(); await telegram.loadURL('about:blank'); }
  const evaluate = code => wc.executeJavaScript(code);
  await waitFor(() => evaluate('typeof window.workspace === "object"').catch(() => false), Boolean);
  const invoke = (name, value) => evaluate(`window.workspace.command(${JSON.stringify(name)}, ${JSON.stringify(value || {})})`);

  await waitFor(() => evaluate('!document.getElementById("home").classList.contains("hidden")'), Boolean);
  assert.equal(await evaluate('document.querySelectorAll("#tabs .tab:not(.placeholder)").length'), 0, 'An empty workspace renders no Start chip.');
  await waitFor(() => evaluate('document.querySelector("#tabs .tab.placeholder.active .tab-title")?.textContent'), text => text === 'New tab', 12000);
  assert.ok((await evaluate('document.querySelector("#tabs .tab.placeholder img.tab-favicon").src')).endsWith('/assets/favicon.svg'), 'A tab that is not on a website yet wears the default favicon.');
  assert.equal(await evaluate('!!document.querySelector(".workspace-footer, #version-label, #build-badge, #workspace-status, #connection-status, #status-more, #shortcuts-button, #home .home-symbol, .home-bottom, #vm-toggle")'), false, 'No footer, version, status or home logo on the main screen.');
  assert.equal(await evaluate('document.getElementById("home").textContent.includes("Local Chromium")'), false);
  assert.ok((await evaluate('getComputedStyle(document.getElementById("home")).backgroundImage')).includes('newtab-backdrop.png'), 'The empty state keeps the backdrop image.');

  const tab = await invoke('create-tab');
  const newtabWc = await waitFor(() => webContents.getAllWebContents().find(item => item !== wc && item.getURL().endsWith('/newtab.html')), Boolean);
  await waitFor(() => newtabWc.executeJavaScript('document.readyState === "complete"').catch(() => false), Boolean);
  let state = await evaluate('window.workspace.getState()');
  const current = state.tabs.find(item => item.id === tab.id);
  assert.ok(current.url.endsWith('/newtab.html'), `New tab loads the bundled page, got ${current.url}`);
  assert.equal(current.internal, true);
  assert.equal(current.title, 'New tab');
  await waitFor(() => evaluate('document.querySelectorAll("#tabs .tab").length'), count => count === 1);
  assert.ok(!(await evaluate('[...document.querySelectorAll("#tabs .tab-title")].some(el => el.textContent === "Start")')), 'No Start chip beside real tabs.');
  assert.equal(await evaluate('document.getElementById("address").value'), '', 'The address bar stays empty on the backdrop.');
  assert.ok(await evaluate('document.getElementById("home").classList.contains("hidden")'), 'The home empty state hides behind a real tab.');
  await invoke('control', { id: tab.id, controller: 'agent' });
  const connection = JSON.parse(fs.readFileSync(path.join(profile, 'connection.json')));
  // readyState covers the document, not the backdrop's decode and raster: a
  // loaded runner can return a still-dark first frame, so capture until the
  // image is actually on screen.
  let bright = 0, status = 0;
  await waitFor(async () => {
    const shot = await fetch(`${connection.url}/v1/tabs/${tab.id}/screenshot`, { headers: { Authorization: `Bearer ${connection.token}`, 'X-Hermes-Bot': '4242' } });
    status = shot.status;
    if (status !== 200) return false;
    const bitmap = nativeImage.createFromBuffer(Buffer.from((await shot.json()).base64, 'base64')).toBitmap();
    bright = 0;
    for (let i = 0; i < bitmap.length; i += 4) if (bitmap[i] > 100) bright++;
    return bright > 500;
  }, Boolean);
  assert.equal(status, 200, 'the screenshot endpoint answered');
  assert.ok(bright > 500, `The backdrop image renders inside the tab (${bright} bright pixels).`);
  const capturePage = newtabWc.capturePage;
  newtabWc.capturePage = () => Promise.reject(new Error('UnknownVizError'));
  const fallback = await fetch(`${connection.url}/v1/tabs/${tab.id}/screenshot`, { headers: { Authorization: `Bearer ${connection.token}`, 'X-Hermes-Bot': '4242' } });
  newtabWc.capturePage = capturePage;
  assert.equal(fallback.status, 200, await fallback.clone().text());
  assert.ok(!nativeImage.createFromBuffer(Buffer.from((await fallback.json()).base64, 'base64')).isEmpty(), 'A failed compositor copy falls back to a DevTools capture.');

  // A site with its own icon: same origin, so the app fetches it and the tab wears it; the blank tab keeps the default.
  const icon = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  server = http.createServer((req, res) => req.url === '/icon.png' ? (res.setHeader('Content-Type', 'image/png'), res.end(icon)) : res.end('<title>fixture</title><link rel="icon" href="/icon.png">'));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const httpTab = await invoke('create-tab', { url: `http://127.0.0.1:${server.address().port}` });
  const httpWc = await waitFor(() => webContents.getAllWebContents().find(item => item !== wc && item.getURL().startsWith('http://127.0.0.1')), Boolean);
  await waitFor(() => evaluate(`(() => { const img = document.querySelector('#tabs .tab[data-tab-id="${httpTab.id}"] img.tab-favicon'); return img && img.src.startsWith('data:image/png') && !img.classList.contains('default'); })()`), Boolean);
  assert.ok((await evaluate(`document.querySelector('#tabs .tab[data-tab-id="${tab.id}"] img.tab-favicon').src`)).endsWith('/assets/favicon.svg'), 'The blank tab keeps the default favicon beside a site tab.');
  await invoke('navigate', { id: httpTab.id, url: 'about:blank' });
  await waitFor(() => httpWc.getURL(), url => url.endsWith('/newtab.html'));
  state = await evaluate('window.workspace.getState()');
  assert.equal(state.tabs.find(item => item.id === httpTab.id).internal, true, 'Navigating to about:blank resolves to the backdrop.');

  await invoke('close-tab', { id: httpTab.id });
  await invoke('close-tab', { id: tab.id });
  state = await evaluate('window.workspace.getState()');
  assert.equal(state.activeTabId, 'home', 'Closing the last tab returns to the empty backdrop state.');
  assert.equal(await evaluate('document.querySelectorAll("#tabs .tab:not(.placeholder)").length'), 0);

  // Workspace chrome: compact header, equal-size caption controls, no removed labels.
  assert.equal(await evaluate('document.querySelectorAll(".workspace-header, .agent-browser-row, #restore-bots, .side-footnote, .workspace-label").length'), 0, 'Removed labels and the restore control are gone.');
  assert.ok(await evaluate('!!document.getElementById("browser-collapse") && !document.getElementById("vm-toggle")'), 'The collapse button exists; the expand-bot-screen button is gone.');
  assert.equal(await evaluate('document.getElementById("browser-collapse").parentElement.className'), 'pane-actions', 'Collapse sits in the tab bar actions.');
  assert.equal(await evaluate('document.querySelectorAll(".pane-actions > *").length'), 1, 'It is the only top-right button.');
  const caps = await evaluate('["add-bot","sort-bots"].map(id => { const r = document.getElementById(id).getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; })');
  assert.ok(caps.every(size => size.w === caps[0].w && size.h === caps[0].h), `Search row controls share one size: ${JSON.stringify(caps)}`);
  assert.equal(await evaluate('document.getElementById("settings-button").closest(".agent-presence")?.id'), 'agent-presence', 'The settings gear lives inside the bot tile.');

  await invoke('settings', { showBrowser: false });
  await waitFor(() => evaluate('document.getElementById("shell").classList.contains("browser-hidden")'), Boolean);
  assert.equal((await evaluate('window.workspace.getState()')).showBrowser, false);
  assert.equal(await evaluate('document.querySelector(".workspace-pane").getBoundingClientRect().width'), 0, 'Hiding the browser collapses the workspace pane.');
  assert.ok(await evaluate('document.getElementById("browser-collapse").getBoundingClientRect().width > 0'), 'The collapse button stays pinned when hidden.');
  assert.ok(await evaluate('document.querySelector(".chat-pane").getBoundingClientRect().width > innerWidth - 320'), 'The chat pane expands into the freed space.');

  // Collapsing the bot list while the browser is hidden must not break the grid.
  await invoke('settings', { showBots: false });
  await waitFor(() => evaluate('document.getElementById("shell").classList.contains("bots-hidden")'), Boolean);
  assert.ok(await evaluate('document.querySelector(".chat-pane").getBoundingClientRect().width > innerWidth - 100'), 'Both collapses together leave chat full-width.');
  assert.ok(await evaluate('document.getElementById("browser-collapse").getBoundingClientRect().width > 0'), 'Pinned controls survive the combined collapse.');
  await invoke('settings', { showBots: true });

  await evaluate('document.getElementById("browser-collapse").click()');
  await waitFor(() => evaluate('!document.getElementById("shell").classList.contains("browser-hidden")'), Boolean);
  assert.equal((await evaluate('window.workspace.getState()')).showBrowser, true, 'The pinned button restores the browser pane.');

  // A page that closes itself (OAuth popups end with window.close()) must drop
  // its tab instead of leaving a zombie that crashes the next savePreferences.
  const doomed = await invoke('create-tab');
  const doomedWc = await waitFor(() => webContents.getAllWebContents().find(item => item !== wc && item.getURL().endsWith('/newtab.html')), Boolean);
  doomedWc.destroy();
  state = await waitFor(() => evaluate('window.workspace.getState()'), s => s.tabs.every(t => t.id !== doomed.id));
  assert.equal(state.activeTabId, 'home', 'A self-closed page drops its tab cleanly.');
  const saved = JSON.parse(fs.readFileSync(path.join(profile, 'preferences.json'), 'utf8'));
  assert.equal(saved.savedTabs.length, 0, 'Destroyed tabs are not persisted.');

  // Bot tabs are scoped to the bot being viewed; user tabs stay in every
  // strip. Selection moves with the bot, hidden pages stay alive, and a
  // hidden bot's needs-you state still reaches its sidebar row.
  const base = `http://127.0.0.1:${server.address().port}`;
  const pick = id => evaluate(`window.workspace.command('open-bot', { id: ${JSON.stringify(id)} }).catch(() => {})`);
  const selectedBot = () => evaluate('window.workspace.getState().then(value => value.selectedBotId)');
  const stripIds = () => evaluate(`[...document.querySelectorAll('#tabs .tab:not(.placeholder)')].map(item => item.dataset.tabId)`);
  const loadedPath = suffix => webContents.getAllWebContents().find(item => item !== wc && item.getURL() === `${base}/${suffix}`);
  const openScope = async suffix => {
    const created = await invoke('create-tab', { url: `${base}/${suffix}` });
    await waitFor(() => loadedPath(suffix), Boolean);
    return created;
  };
  const userScope = await openScope('user-scope');
  const botA = await openScope('bot-a');
  await invoke('control', { id: botA.id, controller: 'agent' });
  state = await evaluate('window.workspace.getState()');
  assert.equal(state.tabs.find(item => item.id === botA.id).owner, 'bot');
  assert.equal(state.tabs.find(item => item.id === botA.id).botId, '4242');
  assert.ok((await stripIds()).includes(botA.id), 'the viewed bot’s tab is listed');

  await invoke('pin-tab', { id: botA.id, pinned: true });
  await waitFor(async () => (await stripIds())[0] === botA.id && await evaluate(`document.querySelector('#tabs .tab[data-tab-id=${JSON.stringify(botA.id)}]')?.classList.contains('pinned')`), Boolean);
  state = await evaluate('window.workspace.getState()');
  assert.equal(state.tabs.find(item => item.id === botA.id).pinned, true, 'a pinned tab is marked in state');
  await invoke('pin-tab', { id: botA.id, pinned: false });
  await waitFor(async () => (await stripIds())[0] === userScope.id, Boolean);

  await pick('5151');
  await waitFor(() => selectedBot(), id => id === '5151');
  await waitFor(async () => (await stripIds()).includes(userScope.id) && !(await stripIds()).includes(botA.id), Boolean);
  state = await evaluate('window.workspace.getState()');
  assert.equal(state.activeTabId, userScope.id, 'another bot’s page is never left on screen');
  assert.ok(state.tabs.some(item => item.id === botA.id), 'the hidden tab remains in state');
  assert.ok(loadedPath('bot-a') && !loadedPath('bot-a').isDestroyed(), 'the hidden tab keeps running');

  const botB = await openScope('bot-b');
  await invoke('control', { id: botB.id, controller: 'agent' });
  await pick('4242');
  await waitFor(() => selectedBot(), id => id === '4242');
  await waitFor(async () => {
    const ids = await stripIds();
    return ids.includes(botA.id) && ids.includes(userScope.id) && !ids.includes(botB.id);
  }, Boolean);
  state = await evaluate('window.workspace.getState()');
  assert.equal(state.activeTabId, botA.id, 'returning to a bot restores its own last tab');

  await invoke('control', { id: botA.id, controller: 'human' });
  state = await evaluate('window.workspace.getState()');
  assert.equal(state.tabs.find(item => item.id === botA.id).owner, 'user', 'taking a tab back makes it the user’s again');
  await pick('5151');
  await waitFor(() => selectedBot(), id => id === '5151');
  await waitFor(async () => (await stripIds()).includes(botA.id), Boolean, 4000);

  const released = await fetch(`${connection.url}/v1/tabs/${botB.id}/control`, { method: 'POST',
    headers: { Authorization: `Bearer ${connection.token}`, 'X-Hermes-Bot': '5151', 'Content-Type': 'application/json' },
    body: JSON.stringify({ controller: 'human', reason: 'login', note: 'Hidden needs you' }) });
  assert.equal(released.status, 200, await released.clone().text());
  await pick('4242');
  await waitFor(() => selectedBot(), id => id === '4242');
  await waitFor(() => evaluate(`!!document.querySelector('[data-bot-id="5151"] .waiting-badge')`), Boolean);
  assert.ok(!(await stripIds()).includes(botB.id), 'the waiting bot’s tab itself stays hidden');

  console.log('PASS: new tabs open on the Hermes backdrop, no Start chip, empty state keeps the image, workspace chrome is compact.');
  console.log('PASS: bot tabs follow their bot, hidden tabs keep running, take-back reverts ownership, and hidden needs-you reaches the sidebar.');
  quitFixture(server);
}).catch(error => { console.error(error.stack); server?.close(); app.exit(1); });
