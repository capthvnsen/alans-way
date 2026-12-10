// Real main, preload and renderer against a local multiplexed Hermes Webapp stand-in:
// two bots auto-link to their own profiles, switching bots retargets the one embedded app
// and its Canvas page, and an unlinked bot never inherits another profile.
// Run: npm run test:hermes-profiles
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { app, BrowserWindow, session, webContents } = require('electron');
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
const listen = (handler) => new Promise(resolve => { const server = http.createServer(handler); server.listen(0, '127.0.0.1', () => resolve(server)); });

(async () => {
  const server = await listen((req, res) => {
    if (req.url === '/api/status') {
      res.setHeader('Content-Type', 'application/json');
      return res.end('{"version":"0.23.0","auth_required":true,"gateway_shared_with":["default","gb-family-dental","gb-netty","gb-personal"]}');
    }
    res.setHeader('Content-Type', 'text/html');
    res.end('<!doctype html><title>Hermes profile fixture</title><main>Hermes</main>');
  });
  const address = `http://127.0.0.1:${server.address().port}/`;
  const prefsFile = path.join(profile, 'preferences.json');
  fs.writeFileSync(prefsFile, JSON.stringify({ onboarded: true, preview: false, hermesWebappUrl: address, chatSurface: 'hermes-desktop',
    bots: [
      { id: '1001', isBot: true, name: 'Family Dental', username: 'family_dental_bot' },
      { id: '1002', isBot: true, name: 'Netty', username: 'netty_bot' },
      { id: '1003', isBot: true, name: 'Unmatched', username: 'unmatched_bot' },
    ], selectedBotId: '1001' }));
  require('../src/main.cjs');

  const win = await until(() => BrowserWindow.getAllWindows()[0], 'workspace window');
  const shell = win.webContents;
  await until(() => !shell.isLoading() && shell.getURL().endsWith('index.html'), 'workspace page');
  const run = (expression) => shell.executeJavaScript(expression);
  const state = () => run('workspace.getState()');
  const saved = () => JSON.parse(fs.readFileSync(prefsFile, 'utf8'));
  const partition = session.fromPartition('persist:hermes-webapp');
  const appViews = () => webContents.getAllWebContents().filter(contents => contents.session === partition && !contents.isDestroyed() && contents.getURL().startsWith(address));
  const queryProfile = (contents) => { try { return new URL(contents.getURL()).searchParams.get('profile') || ''; } catch { return ''; } };
  const profileIs = async (contents, profileName, why) => {
    await until(async () => !contents.isDestroyed() && queryProfile(contents) === profileName && !contents.isLoading(), `${why} (${profileName})`);
    return contents;
  };

  // The profile list auto-links exact normalized name matches only, and saves that shape.
  await until(async () => {
    const now = await state();
    return now.botHermes?.[1001]?.profile === 'gb-family-dental' && now.botHermes?.[1002]?.profile === 'gb-netty' && !now.botHermes?.[1003];
  }, 'automatic bot/profile links');
  await until(() => saved().botHermes?.[1001]?.profile === 'gb-family-dental' && saved().botHermes?.[1002]?.profile === 'gb-netty' && !saved().botHermes?.[1003], 'links persisted');

  await until(async () => (await state()).chatTarget === 'webapp', 'Family Dental on Hermes Desktop');
  const chat = await profileIs(await until(() => appViews()[0], 'embedded webapp'), 'gb-family-dental', 'bot A chat profile');
  assert.equal(new URL(chat.getURL()).searchParams.get('win'), 'secondary');

  // Switching bots navigates the same embedded view to that bot's own profile.
  await run(`workspace.command('open-bot', { id: '1002' })`);
  await until(async () => (await state()).chatBotId === '1002' && (await state()).chatTarget === 'webapp', 'Netty selected');
  await profileIs(chat, 'gb-netty', 'bot B chat profile');
  assert.equal(chat.isDestroyed(), false, 'the chat view is retargeted, not replaced');
  assert.equal(appViews().length, 1, 'one shared chat view');

  // An unlinked bot has only Telegram: Hermes is neither chosen nor offered.
  await assert.rejects(run(`workspace.command('open-bot', { id: '1003', surface: 'hermes-desktop' })`), /not set up/);
  await run(`workspace.command('open-bot', { id: '1003' })`);
  await until(async () => (await state()).chatBotId === '1003' && (await state()).chatTarget === 'telegram', 'unlinked bot on Telegram');
  assert.deepEqual((await state()).inbox[1003].gateways, ['telegram']);
  const menu = await run(`(() => { document.getElementById('chat-name').click(); const items = [...document.querySelectorAll('#chat-menu [data-gateway]')].map(item => item.dataset.gateway); document.getElementById('chat-name').click(); return items; })()`);
  assert.equal(menu.includes('hermes-desktop'), false, 'Hermes is not offered for an unlinked bot');

  // Canvas pages share the same selected profile and retarget when the bot changes.
  await run(`workspace.command('open-bot', { id: '1001' })`);
  await profileIs(chat, 'gb-family-dental', 'back on bot A');
  await run(`workspace.command('canvas-tab', { tab: 'artifacts' })`);
  const canvas = await until(() => appViews().find(contents => contents !== chat), 'Canvas webapp view');
  await profileIs(canvas, 'gb-family-dental', 'bot A Canvas profile');
  assert.equal(new URL(canvas.getURL()).hash, '#/artifacts');
  await run(`workspace.command('open-bot', { id: '1002' })`);
  await run(`workspace.command('canvas-tab', { tab: 'artifacts' })`);
  await profileIs(canvas, 'gb-netty', 'bot B Canvas profile');
  assert.equal(new URL(canvas.getURL()).hash, '#/artifacts');
  assert.equal(canvas.isDestroyed(), false, 'the Canvas view is retargeted, not replaced');

  // A same-origin pop-out follows the selected profile, then closes rather than falling back.
  await chat.executeJavaScript(`void window.open(${JSON.stringify(`${address}?win=secondary&profile=gb-netty#/artifacts`)}, '_blank', 'noopener,noreferrer')`, true);
  const popupWindow = await until(() => BrowserWindow.getAllWindows().find(item => item.webContents.session === partition), 'Hermes pop-out');
  const popup = popupWindow.webContents;
  await profileIs(popup, 'gb-netty', 'bot B pop-out profile');
  await run(`workspace.command('open-bot', { id: '1001' })`);
  await profileIs(popup, 'gb-family-dental', 'bot A pop-out profile');
  assert.equal(popup.isDestroyed(), false, 'the pop-out is retargeted, not replaced');

  await run(`workspace.command('open-bot', { id: '1003' })`);
  await until(async () => (await state()).chatTarget === 'telegram' && (await state()).canvasTab === 'browser', 'unlinked bot hides Hermes Canvas');
  await until(() => popup.isDestroyed(), 'pop-out closes for an unlinked bot');

  // Settings lists the served profiles and None; choosing None is a user choice that auto-linking never revives.
  await run(`document.getElementById('settings-fallback').click()`);
  await run(`document.getElementById('settings-category-bots').click()`);
  await until(() => run(`!!document.querySelector('.hermes-profile-select[data-bot-id="1001"]')`), 'Hermes profile picker');
  assert.deepEqual(await run(`[...document.querySelector('.hermes-profile-select[data-bot-id="1001"]').options].map(option => option.value)`), ['', 'default', 'gb-family-dental', 'gb-netty', 'gb-personal']);
  assert.equal(await run(`document.querySelector('.hermes-profile-select[data-bot-id="1001"]').closest('.bot-settings-row').textContent.includes('No Hermes profile linked')`), false);
  assert.equal(await run(`document.querySelector('.hermes-profile-select[data-bot-id="1003"]').closest('.bot-settings-row').textContent.includes('No Hermes profile linked')`), true);
  await run(`(() => { const select = document.querySelector('.hermes-profile-select[data-bot-id="1001"]'); select.value = ''; select.dispatchEvent(new Event('change')); })()`);
  await until(() => saved().botHermes?.[1001]?.profile === '', 'None choice persisted');
  await run(`workspace.command('webapp-retry')`);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(saved().botHermes?.[1001]?.profile, '', 'an explicit None survives another profile-list read');
  assert.deepEqual((await state()).inbox[1001].gateways, ['telegram']);

  console.log('hermes profiles: ok');
  quitFixture(server);
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
  app.exit(1);
});
