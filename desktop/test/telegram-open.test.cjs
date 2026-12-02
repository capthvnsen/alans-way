const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { sanitizeBots } = require('../src/core.cjs');
const { openUsernameScript, createTelegramOpenQueue, telegramChatIdFromUrl, telegramRenderedChatScript, clearTelegramComposerScript } = require('../src/telegram-open.cjs');
const { ipcErrorMessage } = require('../src/ipc-error.js');

// Exercise the shipped command, including its old hash path, without loading
// the app, a real Telegram session, or any preferences.
const source = fs.readFileSync(path.join(__dirname, '../src/main.cjs'), 'utf8');
const command = source.slice(source.indexOf("      case 'open-username': {"), source.indexOf("      default: throw new Error('Unknown workspace command.');"));
const hash = source.slice(source.indexOf('async function openTelegramHash('), source.indexOf('// The guest script narrates phases'));
const helper = source.slice(source.indexOf('let openingTelegramUsername = false;'), source.indexOf('// Changing only the hash'));
function fixture({ result, failure } = {}) {
  const prefs = { selectedBotId: 'old-bot', bots: [] };
  let navigations = 0;
  const run = vm.runInNewContext(`(async value => {
    ${hash}
    ${helper}
    switch ('open-username') { ${command} }
    return getState();
  })`, {
    prefs, TELEGRAM: 'https://web.telegram.org/a/', telegramStatus: 'connected', sanitizeBots, openUsernameScript,
    avatarStore: { prepareBot: bot => bot },
    telegramView: { webContents: { getURL: () => 'https://web.telegram.org/a/',
      loadURL: async () => { navigations++; if (failure) throw failure; },
      executeJavaScript: async () => { if (failure) throw failure; return result; }, isDestroyed: () => false } },
    boundedJs: (wc, script) => wc.executeJavaScript(script),
    selectAgent: id => { prefs.selectedBotId = id; }, savePreferences: () => {},
    watchChange: () => {}, broadcastNow: () => {}, getState: () => ({ selectedBotId: prefs.selectedBotId }),
  });
  return { run: username => run({ username }), prefs, navigations: () => navigations };
}

test('a blank chat is a command failure and preserves the current bot', async () => {
  const f = fixture();
  await assert.rejects(f.run('alanfresh4060_bot'), /could not open/);
  assert.equal(f.prefs.selectedBotId, 'old-bot');
  assert.equal(f.navigations(), 0, 'username resolution must not use an ignored hash');
});
test('Telegram execution failures reach the caller', async () => {
  const f = fixture({ failure: Error('Telegram is offline') });
  await assert.rejects(f.run('@alanfresh4060_bot'), /offline/);
  assert.equal(f.prefs.selectedBotId, 'old-bot');
});
test('only a confirmed open acknowledges success', async () => {
  const f = fixture({ result: { ok: true, bot: { id: '123', isBot: true, username: 'alanfresh4060_bot' } } });
  const result = await f.run('@alanfresh4060_bot');
  assert.equal(result.ok, true);
  assert.equal(f.prefs.selectedBotId, '123');
  assert.equal(f.navigations(), 0);
  assert.equal(f.prefs.bots[0].isBot, true);
});
test('a success for a different username or an unverified user is refused', async () => {
  for (const bot of [{ id: '123', isBot: true, username: 'another_bot' }, { id: '123', username: 'alanfresh4060_bot' }]) {
    const f = fixture({ result: { ok: true, bot } });
    await assert.rejects(f.run('alanfresh4060_bot'), /could not open/);
    assert.equal(f.prefs.selectedBotId, 'old-bot');
    assert.equal(f.prefs.bots.length, 0);
  }
});
test('a page resolution error reaches the caller', async () => {
  const f = fixture({ result: { ok: false, error: 'Username was not found' } });
  await assert.rejects(f.run('alanfresh4060_bot'), /not found/);
});

const renderer = fs.readFileSync(path.join(__dirname, '../src/renderer.js'), 'utf8');
const modalStart = renderer.indexOf('function showAddBot()');
const modal = renderer.slice(modalStart, renderer.indexOf('\nfunction ', modalStart));
function modalFixture(command) {
  const nodes = [];
  let closes = 0;
  const element = (tag, cls, text = '') => {
    const el = { tag, textContent: text, disabled: false, isConnected: true, value: '@alanfresh4060_bot',
      append: () => {}, setAttribute: (key, value) => { el[key] = value; }, focus: () => {} };
    nodes.push(el); return el;
  };
  const show = vm.runInNewContext(`(${modal})`, { element, ipcErrorMessage, openModal: () => {}, closeModal: () => closes++, $: () => ({ append: () => {} }), api: { command } });
  show();
  return { nodes, form: nodes.find(n => n.tag === 'form'), error: nodes.find(n => n.role === 'alert'),
    button: nodes.find(n => n.tag === 'button'), input: nodes.find(n => n.tag === 'input'), closes: () => closes };
}
test('modal stays open with an inline error and can retry after failure', async () => {
  let success = false;
  const f = modalFixture(async () => { if (!success) throw Error("Error invoking remote method 'workspace:command': Error: Bot could not be resolved"); return { ok: true }; });
  await f.form.onsubmit({ preventDefault() {} });
  assert.equal(f.closes(), 0);
  assert.equal(f.error.textContent, 'Bot could not be resolved');
  assert.equal(f.button.disabled, false);
  assert.equal(f.input.disabled, false);
  success = true;
  await f.form.onsubmit({ preventDefault() {} });
  assert.equal(f.closes(), 1);
});
test('modal waits for explicit success and suppresses duplicate submissions', { timeout: 1000 }, async () => {
  let finish, calls = 0;
  const f = modalFixture(() => { calls++; return new Promise(resolve => { finish = resolve; }); });
  const pending = f.form.onsubmit({ preventDefault() {} });
  assert.equal(f.button.disabled, true);
  assert.equal(f.input.disabled, true);
  await f.form.onsubmit({ preventDefault() {} });
  assert.equal(calls, 1);
  finish({ selectedBotId: 'old-bot' });
  await pending;
  assert.equal(f.closes(), 0, 'a truthy workspace state does not prove a chat opened');
  assert.match(f.error.textContent, /did not open/);
});
test('invalid usernames never reach Telegram', async () => {
  const f = fixture();
  await assert.rejects(f.run('bot?start=payload'), /username/);
  assert.equal(f.prefs.selectedBotId, 'old-bot');
});

test('telegramChatIdFromUrl accepts only canonical bot ids in a URL hash', () => {
  const base = 'https://web.telegram.org/a/';
  const cases = [
    ['#123', `${base}#123`, '123'],
    ['#-100123', `${base}#-100123`, ''],
    ['#@somebot', `${base}#@somebot`, ''],
    ['#123_456', `${base}#123_456`, '123'],
    ['#123/456', `${base}#123/456`, '123'],
    ['#123abc', `${base}#123abc`, ''],
    ['#123?x=1', `${base}#123?x=1`, ''],
    ['?p=123', `${base}?p=123`, ''],
    ['empty hash', base, ''],
    ['not a url #123', 'not a url #123', ''],
    ['21-digit id', `${base}#123456789012345678901`, ''],
    ['?account=2#123', `${base}?account=2#123`, '123'],
    ['#123_junk', `${base}#123_junk`, ''],
    ['#123#456', `${base}#123#456`, ''],
    ['#0123', `${base}#0123`, ''],
  ];
  for (const [name, input, expected] of cases) assert.equal(telegramChatIdFromUrl(input), expected, name);
});


const shareCommand = source.slice(source.indexOf("      case 'share-page': {"), source.indexOf("      case 'handoff':"));
function shareFixture({
  openResult,
  initialUrl = 'https://web.telegram.org/a/#999',
  renderedPeer,
  moveAwayAfterInsert = false,
  moveRenderedAwayAfterInsert = false,
  becomeReadyAfter = 0,
} = {}) {
  const cdp = [], evaluations = [], actions = [];
  let url = initialUrl, attached = false, probes = 0, focused = true, cleared = 0;
  let peer = renderedPeer ?? telegramChatIdFromUrl(initialUrl);
  const tab = { view: { webContents: { getURL: () => 'https://example.com/article', getTitle: () => 'Example article' } } };
  const tg = {
    isDestroyed: () => false,
    isLoading: () => false,
    getURL: () => url,
    executeJavaScript: async script => {
      evaluations.push(script);
      if (telegramRenderedChatScript && script === telegramRenderedChatScript()) {
        actions.push('probe');
        probes++;
        if (becomeReadyAfter && probes >= becomeReadyAfter) peer = '123';
        return { peerId: peer, hasComposer: true, point: { x: 10, y: 10 }, composerFocused: focused };
      }
      if (clearTelegramComposerScript && script === clearTelegramComposerScript()) { cleared++; return true; }
      return null;
    },
    debugger: {
      isAttached: () => attached,
      attach: () => { attached = true; },
      detach: () => { attached = false; },
      sendCommand: async (method) => {
        cdp.push(method);
        actions.push(method);
        if (method === 'Input.insertText' && moveAwayAfterInsert) {
          url = 'https://web.telegram.org/a/#999';
          peer = '999';
        }
        if (method === 'Input.insertText' && moveRenderedAwayAfterInsert) peer = '999';
      },
    },
  };
  const run = vm.runInNewContext(`(async () => { switch ('share-page') { ${shareCommand} } })`, {
    tabs: { get: id => id === 'tab' ? tab : undefined }, shownTabId: () => 'tab',
    prefs: { selectedBotId: '123' }, telegramView: { webContents: tg },
    openBot: async id => { assert.equal(id, '123'); return openResult; }, telegramChatIdFromUrl,
    telegramRenderedChatScript, clearTelegramComposerScript, SHARE_CHAT_PROBE_MS: 300,
    withTimeout: promise => promise, CDP_COMMAND_MS: 1000, setTimeout,
  });
  return { run, cdp, evaluations, actions, probes: () => probes, cleared: () => cleared };
}

test('share-page treats a skipped bot open as failure and never types into the open chat', async () => {
  const f = shareFixture({ openResult: { skipped: true } });
  await assert.rejects(f.run(), /did not open that chat/i);
  assert.equal(f.evaluations.length, 0, 'the composer is never probed');
  assert.deepEqual(f.cdp, [], 'nothing is typed or sent');
});

test('share-page re-verifies the committed bot chat before typing', async () => {
  const f = shareFixture({ openResult: undefined });
  await assert.rejects(f.run(), /did not open that chat/i);
  assert.equal(f.evaluations.length, 0, 'the composer is never probed');
  assert.deepEqual(f.cdp, [], 'nothing is typed or sent');
});

test('share-page re-verifies the committed bot chat immediately before Enter', async () => {
  const f = shareFixture({ openResult: undefined, initialUrl: 'https://web.telegram.org/a/#123', moveAwayAfterInsert: true });
  await assert.rejects(f.run(), /did not open that chat/i);
  assert.ok(f.cdp.includes('Input.insertText'), 'the text was inserted while the right chat was open');
  assert.equal(f.cdp.includes('Input.dispatchKeyEvent'), false, 'Enter is never sent after the chat changes');
  assert.equal(f.cleared(), 1, 'the unsent insertion is undone even when the hash has already moved');
});

test('share-page does not type when the hash names bot A but bot B is rendered', async () => {
  const f = shareFixture({ initialUrl: 'https://web.telegram.org/a/#123', renderedPeer: '999' });
  await assert.rejects(f.run(), /did not open that chat/i);
  assert.deepEqual(f.cdp, [], 'nothing is clicked, typed or sent');
});

test('share-page waits for the intended chat to render and sends once to it', async () => {
  const f = shareFixture({ initialUrl: 'https://web.telegram.org/a/#123', renderedPeer: '999', becomeReadyAfter: 2 });
  await f.run();
  const firstMouse = f.actions.indexOf('Input.dispatchMouseEvent');
  assert.ok(f.actions.slice(0, firstMouse).filter(action => action === 'probe').length >= 2, 'the click waits for the rendered peer to change');
  assert.deepEqual(f.cdp, [
    'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent', 'Input.insertText',
    'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent',
  ]);
});

test('share-page does not send Enter when only the rendered peer changes after insert', async () => {
  const f = shareFixture({ initialUrl: 'https://web.telegram.org/a/#123', moveRenderedAwayAfterInsert: true });
  await assert.rejects(f.run(), /did not open that chat/i);
  assert.ok(f.cdp.includes('Input.insertText'), 'the text was inserted while the right chat was open');
  assert.equal(f.cdp.includes('Input.dispatchKeyEvent'), false, 'Enter is never sent after the rendered chat changes');
  assert.equal(f.cleared(), 1, 'the unsent insertion is undone when focus still allows it');
});

function hashFixture({ initialUrl = 'https://web.telegram.org/a/#123', rendered = {} } = {}) {
  const events = [];
  let url = initialUrl;
  const wc = {
    getURL: () => url,
    isDestroyed: () => false,
    reload: () => events.push('reload'),
    executeJavaScript: async () => {
      events.push('probe');
      return { peerId: '', hasComposer: false, point: null, composerFocused: false, ...rendered };
    },
  };
  const run = vm.runInNewContext(`(async () => { ${hash}; await openTelegramHash('123'); })`, {
    TELEGRAM: 'https://web.telegram.org/a/', telegramView: { webContents: wc }, telegramRenderedChatScript,
    throwIfTelegramOpenAborted: () => {}, raceTelegramOpenAbort: promise => promise,
    boundedJs: (wc, script) => wc.executeJavaScript(script),
    settleNavigation: async (_wc, trigger) => { trigger(); },
    signInGate: { load: async (_wc, target) => { events.push('load'); url = target; } },
    watchChange: () => {},
  });
  return { run, events };
}

test('openTelegramHash does not reload a healthy rendered chat at the target URL', async () => {
  const f = hashFixture({ rendered: { peerId: '123', hasComposer: true, point: { x: 10, y: 10 } } });
  await f.run();
  assert.deepEqual(f.events, ['probe'], 'the healthy chat is verified and left alone');
});

test('openTelegramHash reloads a same-URL chat that is not rendered', async () => {
  const f = hashFixture({ rendered: { peerId: '999', hasComposer: true, point: { x: 10, y: 10 } } });
  await f.run();
  assert.ok(f.events.includes('reload'), 'the genuinely stuck chat still reloads');
});

test('an abort race stays open until the in-flight Telegram work settles', async () => {
  const raceSource = source.slice(source.indexOf('async function raceTelegramOpenAbort'), source.indexOf('async function openBot'));
  const raceTelegramOpenAbort = vm.runInNewContext(`(telegramOpenReplaced => { ${raceSource}; return raceTelegramOpenAbort; })`)(() => new Error('Telegram open was replaced.'));
  let releaseAbort, finishWork;
  const token = { aborted: false, promise: new Promise(resolve => { releaseAbort = resolve; }) };
  const work = new Promise(resolve => { finishWork = resolve; });
  const raced = raceTelegramOpenAbort(work, token);
  let settled = false;
  raced.then(() => { settled = true; }, () => { settled = true; });
  token.aborted = true;
  releaseAbort();
  for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(settled, false, 'aborting the waiter must not pretend the in-flight work is done');
  finishWork();
  await assert.rejects(raced, /replaced/);
  assert.equal(settled, true);
});

test('a superseded bot open resolves skipped and lets the latest open proceed', async () => {
  const opened = [];
  const enqueue = createTelegramOpenQueue((id, token) => id === 'stall' ? new Promise(() => {}) : Promise.resolve(!token.aborted && opened.push(id)), { timeoutMs: 20 });
  const stalled = enqueue('stall');
  const followup = enqueue('followup');
  assert.deepEqual(await stalled, { skipped: true });
  await followup;
  assert.deepEqual(opened, ['followup']);
});

test('only the latest queued bot opens and opens stay one at a time', async () => {
  const opened = [];
  let active = 0, concurrent = false;
  const enqueue = createTelegramOpenQueue(async (id, token) => {
    if (token.aborted) return;
    if (active) concurrent = true;
    active++;
    await Promise.race([new Promise(resolve => setTimeout(resolve, 5)), token.promise]);
    active--;
    if (!token.aborted) opened.push(id);
  }, { timeoutMs: 100 });
  const first = enqueue('one');
  await new Promise(resolve => setTimeout(resolve, 0));
  const skipped = enqueue('two');
  const latest = enqueue('three');
  assert.deepEqual(await first, { skipped: true });
  assert.deepEqual(await skipped, { skipped: true });
  await latest;
  assert.deepEqual(opened, ['three']);
  assert.equal(concurrent, false);
});


test('a timed-out open receives an aborted token and records no later navigation step', async () => {
  const events = [];
  const step = (token, name) => { if (!token?.aborted) events.push(name); };
  const enqueue = createTelegramOpenQueue(async (id, token) => {
    step(token, `${id}:start`);
    await new Promise(resolve => setTimeout(resolve, id === 'stall' ? 30 : 1));
    step(token, `${id}:finish`);
  }, { timeoutMs: 10, stop: () => events.push('stop') });
  const stalled = enqueue('stall');
  await assert.rejects(stalled, /Telegram did not open in time/);
  const latest = enqueue('latest');
  await latest;
  assert.deepEqual(events, ['stall:start', 'stop', 'latest:start', 'latest:finish'], 'the aborted open takes no step after webContents.stop()');
});

test('a superseded in-flight open resolves skipped and is aborted before the latest open starts', async () => {
  const events = [];
  let firstToken;
  const enqueue = createTelegramOpenQueue(async (id, token) => {
    if (id === 'one') firstToken = token;
    events.push(`${id}:start`);
    await new Promise(resolve => setTimeout(resolve, id === 'one' ? 30 : 1));
    if (!token?.aborted) events.push(`${id}:finish`);
  }, { timeoutMs: 100, stop: () => events.push('stop') });
  const first = enqueue('one');
  await new Promise(resolve => setTimeout(resolve, 0));
  const latest = enqueue('two');
  assert.deepEqual(await first, { skipped: true });
  assert.equal(firstToken?.aborted, true);
  await latest;
  assert.deepEqual(events, ['one:start', 'stop', 'two:start', 'two:finish']);
});

test('the latest open after a timeout starts only after the in-flight navigation is stopped', async () => {
  const order = [];
  const enqueue = createTelegramOpenQueue(id => {
    order.push(`open:${id}`);
    return id === 'stall' ? new Promise(() => {}) : Promise.resolve();
  }, { timeoutMs: 10, stop: () => order.push('stop') });
  await assert.rejects(enqueue('stall'), /Telegram did not open in time/);
  await enqueue('latest');
  assert.deepEqual(order, ['open:stall', 'stop', 'open:latest']);
});

test('a superseded open finishes before the next underlying open starts', async () => {
  const events = [];
  let finishFirst;
  const enqueue = createTelegramOpenQueue(id => {
    events.push(`${id}:start`);
    if (id === 'one') return new Promise(resolve => { finishFirst = () => { events.push('one:end'); resolve(); }; });
    events.push(`${id}:end`);
    return Promise.resolve();
  }, { timeoutMs: 100, cancellationGraceMs: 200, stop: () => events.push('stop') });
  const first = enqueue('one');
  await new Promise(resolve => setTimeout(resolve, 0));
  const second = enqueue('two');
  assert.deepEqual(await first, { skipped: true });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(events, ['one:start', 'stop'], 'the replacement must not overlap the first navigation');
  finishFirst();
  await second;
  assert.deepEqual(events, ['one:start', 'stop', 'one:end', 'two:start', 'two:end']);
});

test('the cancellation grace starts the next open when the prior open never settles', async () => {
  const events = [];
  const enqueue = createTelegramOpenQueue(id => {
    events.push(`${id}:start`);
    return id === 'one' ? new Promise(() => {}) : Promise.resolve();
  }, { timeoutMs: 100, cancellationGraceMs: 40, stop: () => events.push('stop') });
  const first = enqueue('one');
  await new Promise(resolve => setTimeout(resolve, 0));
  const second = enqueue('two');
  assert.deepEqual(await first, { skipped: true });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(events, ['one:start', 'stop'], 'the grace must elapse before replacing a navigation that ignores abort');
  await second;
  assert.deepEqual(events, ['one:start', 'stop', 'two:start']);
});
