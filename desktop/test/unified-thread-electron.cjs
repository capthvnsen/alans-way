// Unified per-bot thread end to end: real main, preload and renderer against
// the in-process Hermes API mock. CI runs this; it must not use a real profile,
// Telegram account, or Hermes server.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { prepareFixture, quitFixture } = require('./electron-fixture.cjs');
const { createMock } = require('./native-chat-mock.cjs');
const { row, replaceRows, addTelegramCandidate } = require('./unified-fixture.cjs');

const profile = process.env.HERMES_TEST_PROFILE;
assert.ok(profile, 'run with node test/run-electron.cjs test/unified-thread-electron.cjs');
process.env.HERMES_WORKSPACE_ALLOW_LOOPBACK = '1';
prepareFixture(profile);
const KEY = 'mock-key-0000000000000001';
fs.writeFileSync(path.join(profile, 'preferences.json'), JSON.stringify({
  onboarded: true, preview: false,
  bots: [{ id: '1001', isBot: true, name: 'Fixture Bot', username: 'fixture_bot' }],
  selectedBotId: '1001', unifiedThread: false,
}));
const until = async (read, why, ms = 20000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out: ${why}`);
    await new Promise((resolve) => setTimeout(resolve, 35));
  }
};

(async () => {
  const mock = await createMock({ key: KEY }).listen();
  const telegram = mock.sessions.get('telegram_e3455601');
  const botChat = mock.sessions.get('local-0b07c4a7');
  assert.ok(telegram && botChat, 'mock has one Telegram candidate and Bot Chat');
  const otherTelegram = addTelegramCandidate(mock).meta;
  replaceRows(telegram, [
    row(telegram.meta.id, 11, 'user', 'telegram fixture first', 1000),
    row(telegram.meta.id, 13, 'assistant', 'telegram fixture last', 3000),
  ]);
  replaceRows(botChat, [
    row(botChat.meta.id, 12, 'assistant', 'hermes fixture middle', 2000),
  ]);
  require('../src/main.cjs');

  try {
    const win = await until(() => BrowserWindow.getAllWindows()[0], 'workspace window');
    const shell = win.webContents;
    shell.setBackgroundThrottling(false);
    win.show();
    await until(() => !shell.isLoading() && shell.getURL().endsWith('index.html'), 'workspace page');
    const run = (expression) => shell.executeJavaScript(expression);
    const visible = (selector) => run(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); return !!node && !node.classList.contains('hidden') && !!node.offsetParent; })()`);
    const unified = () => run('unifiedChat.getState()');
    const workspace = () => run('workspace.getState()');
    const native = () => run('nativeChat.getState()');
    const rows = () => run(`[...document.querySelectorAll('#unified-pane .nc-list > .nc-row')].map(row => ({ lane: row.dataset.lane, text: row.innerText.replace(/\\s*Copy$/, '').trim(), tag: row.querySelector('.uc-lane-tag')?.textContent || '' }))`);

    await until(async () => (await workspace()).chatTarget === 'telegram', 'initial Telegram target');
    assert.equal(await visible('#telegram-slot'), true, 'preference off keeps the Telegram pane');
    assert.equal(await visible('#unified-pane'), false, 'preference off keeps unified hidden');

    await run(`workspace.command('settings', { nativeChatUrl: ${JSON.stringify(mock.url)}, nativeChatKey: ${JSON.stringify(KEY)} })`);
    await until(async () => (await workspace()).nativeChat.configured === true, 'native chat configured');
    await until(async () => (await workspace()).chatTarget === 'telegram', 'configured but preference-off Telegram target');
    assert.equal(await visible('#telegram-slot'), true, 'a configured Hermes connection alone does not change the pane');
    assert.equal(await visible('#unified-pane'), false);

    await run(`showSettings(); document.getElementById('settings-category-general').click()`);
    await until(() => run(`!!document.getElementById('settings-unified-thread')`), 'unified settings switch');
    assert.equal(await run(`document.getElementById('settings-unified-thread').getAttribute('aria-checked')`), 'false');
    assert.equal(await run(`document.querySelector('#settings-unified-thread').parentElement.parentElement.textContent.includes('Show Telegram, Hermes Desktop and native chat messages together.')`), true, 'switch keeps its one-line description');
    await run(`document.getElementById('settings-unified-thread').click()`);
    await until(async () => (await workspace()).unifiedThread === true, 'unified preference saved');
    await until(async () => (await workspace()).chatTarget === 'unified', 'unified target');
    await until(() => run(`document.getElementById('settings-unified-thread')?.getAttribute('aria-checked') === 'true'`), 'switch reflects the saved preference');
    await run(`document.getElementById('modal-close').click()`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(profile, 'preferences.json'), 'utf8')).unifiedThread, true, 'the settings switch persists through the tracked settings write');

    await until(async () => (await unified())?.lanes?.['hermes-desktop']?.health === 'live', 'unified Hermes lane live');
    await until(() => visible('#unified-pane .uc-composer'), 'unified composer');
    assert.equal(await visible('#telegram-slot'), false, 'Telegram view is hidden while unified is shown');

    await until(() => visible('#unified-pane .uc-bind'), 'Telegram session picker');
    const choices = await run(`[...document.querySelectorAll('#unified-pane .uc-bind-option')].map(item => ({ id: item.dataset.sessionId, text: item.textContent }))`);
    assert.deepEqual(choices.map((choice) => choice.id), [telegram.meta.id, otherTelegram.id]);
    assert.match(choices[0].text, /tg fake/);
    assert.match(choices[1].text, /tg other/);
    assert.equal((await rows()).some((item) => item.lane === 'telegram'), false, 'several candidates do not guess a Telegram lane');
    assert.equal((await unified()).telegramBound, false);
    await run(`document.querySelector('#unified-pane .uc-bind-option[data-session-id="${telegram.meta.id}"]').click()`);
    await until(async () => (await unified())?.telegramBound === true && (await unified())?.lanes?.telegram?.health === 'live', 'chosen Telegram lane live');

    const shown = await until(async () => {
      const list = await rows();
      return ['telegram fixture first', 'hermes fixture middle', 'telegram fixture last'].every((text) => list.some((item) => item.text.includes(text))) && list;
    }, 'messages from both lanes');
    assert.deepEqual(shown.map((item) => item.lane), ['telegram', 'hermes-desktop', 'telegram']);
    assert.deepEqual(shown.map((item) => item.tag), ['Telegram', 'Hermes', 'Telegram']);
    const state = await unified();
    assert.equal(state.botId, '1001');
    assert.equal(state.sendVia, 'hermes-desktop');
    assert.equal(state.lanes.telegram.sendable, false);
    assert.equal(state.lanes.telegram.reason, 'Sending via Telegram comes later.');
    assert.equal(state.telegramTitle, telegram.meta.title, 'the projected state carries the bound chat title only');
    assert.equal(await run(`document.querySelector('#unified-pane .uc-telegram-label')?.textContent`), 'Telegram:');
    assert.equal(await run(`document.querySelector('#unified-pane .uc-telegram-title')?.textContent`), telegram.meta.title);
    assert.equal(await visible('#unified-pane .uc-change-telegram'), true, 'the binding line offers Change');
    assert.equal(await run(`!!document.querySelector('#unified-pane .uc-title')`), false, 'the unified pane does not repeat the bot name');
    assert.equal(JSON.stringify(state).includes(KEY), false, 'the projected state never carries the API key');

    await until(() => JSON.parse(fs.readFileSync(path.join(profile, 'preferences.json'), 'utf8')).unifiedThreads?.['1001']?.telegramSessionId === telegram.meta.id, 'the chosen Telegram candidate binds durably');

    assert.equal(await visible('#unified-pane .uc-bind'), false, 'the picker closes once bound');
    assert.equal(await visible('#unified-pane .uc-change-telegram'), true, 'a bound lane offers Change');
    await run(`document.querySelector('#unified-pane .uc-change-telegram').click()`);
    await until(() => visible('#unified-pane .uc-bind'), 'Change reopens the picker');
    assert.equal(await run(`document.querySelectorAll('#unified-pane .uc-bind-option').length`), 2);
    await run(`document.querySelector('#unified-pane .uc-bind-option').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await until(async () => !(await visible('#unified-pane .uc-bind')), 'Escape closes the Change picker');
    assert.equal(await run(`document.activeElement?.classList.contains('uc-change-telegram')`), true, 'Escape returns focus to Change');
    await run(`document.querySelector('#unified-pane .uc-change-telegram').click()`);
    await until(() => visible('#unified-pane .uc-bind'), 'Change reopens the picker after Escape');
    await run(`document.querySelector('#unified-pane .uc-bind-option[data-session-id="${telegram.meta.id}"]').click()`);
    await until(async () => !(await visible('#unified-pane .uc-bind')), 'picker closes after choosing again');
    await until(async () => (await unified())?.telegramBound === true, 'still bound after choosing again');

    await run(`document.querySelector('#unified-pane .uc-via').click()`);
    await until(() => visible('#unified-pane .uc-via-menu'), 'send-via menu');
    const picker = await run(`[...document.querySelectorAll('#unified-pane .uc-via-item')].map(item => ({ lane: item.dataset.lane, disabled: item.disabled, text: item.textContent }))`);
    const telegramPick = picker.find((item) => item.lane === 'telegram');
    assert.equal(telegramPick?.disabled, true, 'Telegram is present but not sendable');
    assert.match(telegramPick?.text || '', /Sending via Telegram comes later/);
    assert.equal(picker.find((item) => item.lane === 'hermes-desktop')?.disabled, false, 'Hermes is sendable');
    await run(`document.querySelector('#unified-pane .uc-via').click()`);

    const text = 'unified fixture send';
    await run(`(() => { const box = document.querySelector('#unified-pane textarea'); box.value = ${JSON.stringify(text)}; box.dispatchEvent(new Event('input')); box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
    await until(() => mock.requests.some((request) => request.method === 'POST' && request.path === `/api/sessions/${botChat.meta.id}/chat/stream`), 'Bot Chat stream request');
    await until(async () => !(await unified())?.streaming, 'stream finished', 30000);
    await until(async () => (await rows()).some((item) => item.lane === 'hermes-desktop' && item.text.includes(text) && !/Queued|Sending/.test(item.text)), 'sent Hermes row');
    assert.equal(mock.requests.some((request) => request.path === `/api/sessions/${telegram.meta.id}/chat/stream`), false, 'nothing is sent through the Telegram lane');

    const streamCount = () => mock.requests.filter((request) => request.method === 'POST' && request.path === `/api/sessions/${botChat.meta.id}/chat/stream`).length;
    const beforeBusy = streamCount();
    mock.streamDelayMs = 1500;
    mock.streamPaceMs = 100;
    mock.botChatStream = 'stream-long-cancelled.sse';
    const busyText = 'unified fixture busy reply';
    await run(`(() => { const box = document.querySelector('#unified-pane textarea'); box.value = ${JSON.stringify(busyText)}; box.dispatchEvent(new Event('input')); box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
    await until(async () => !!(await unified())?.streaming, 'busy reply running');
    await until(() => visible('#unified-pane .nc-stop'), 'unified Stop while running');
    assert.equal(await visible('#unified-pane .nc-send'), false, 'Send is replaced while the reply runs');
    assert.equal(await run(`document.querySelector('#unified-pane .uc-via')?.textContent`), 'via Hermes', 'the composer keeps the lane while busy');
    assert.equal((await unified()).lanes['hermes-desktop'].sendable, false, 'the running lane is not sendable');
    await until(() => run(`!!document.querySelector('#unified-pane .nc-row.streaming > .nc-bubble')`), 'streaming reply uses the native in-progress row and bubble');

    const whileBusy = 'typed while the reply runs';
    await run(`(() => { const box = document.querySelector('#unified-pane textarea'); box.value = ${JSON.stringify(whileBusy)}; box.dispatchEvent(new Event('input')); box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(await run(`document.querySelector('#unified-pane textarea').value`), whileBusy, 'the busy composer keeps what was typed');
    assert.equal(streamCount(), beforeBusy + 1, 'no second send reaches Hermes while the reply runs');
    await run(`document.querySelector('#unified-pane .nc-stop').click()`);
    await until(async () => !(await unified())?.streaming, 'busy reply stopped');
    mock.streamDelayMs = 0;
    mock.streamPaceMs = 0;
    assert.equal(await run(`document.querySelector('#unified-pane textarea').value`), whileBusy, 'the draft survives stopping the reply');

    mock.sessions.delete(telegram.meta.id);
    mock.sessions.delete(otherTelegram.id);
    await run(`unifiedChat.command('telegramBinding', { sessionId: '' })`);
    await until(async () => (await unified())?.telegramBound === false && (await unified())?.telegramCandidates?.length === 0, 'Telegram binding cleared with no candidates');
    await until(() => run(`document.querySelector('#unified-pane .uc-telegram-label')?.textContent === 'No Telegram chat found for this server yet.'`), 'zero-candidate line');
    assert.equal(await visible('#unified-pane .uc-bind'), false, 'no candidate opens an empty picker');
    assert.equal((await rows()).some((item) => item.lane === 'telegram'), false, 'clearing the binding removes Telegram rows');

    await run(`workspace.command('settings', { unifiedThread: false })`);
    await until(async () => (await workspace()).chatTarget === 'telegram', 'preference back off');
    assert.equal(await visible('#telegram-slot'), true, 'turning the preference back off restores the Telegram pane');
    assert.equal(await visible('#unified-pane'), false);

    await run(`workspace.command('show-native')`);
    await until(async () => (await workspace()).chatTarget === 'native', 'native target');
    await run(`nativeChat.command('open', { sessionId: 'api_1794430923_0a88b908' })`);
    await until(async () => (await native()).activeId === 'api_1794430923_0a88b908', 'another native conversation active');
    await run(`workspace.command('settings', { unifiedThread: true })`);
    await until(async () => (await workspace()).chatTarget === 'unified', 'unified target again');
    await until(async () => (await unified())?.lanes?.['hermes-desktop']?.health === 'live', 'unified Hermes lane live again');
    await until(async () => (await native()).activeId === botChat.meta.id, 'unified reopens Bot Chat');
    await until(async () => (await rows()).some((item) => item.lane === 'hermes-desktop' && item.text.includes('hermes fixture middle')), 'the shared Hermes row is visible again');

    console.log('PASS: unified thread settings switch, Telegram picker, lane merge, Bot Chat sending, busy composer safety, and Bot Chat reopening.');
    mock.close();
    quitFixture();
  } catch (error) {
    mock.close();
    throw error;
  }
})().catch((error) => { console.error(error.stack || error); app.exit(1); });
