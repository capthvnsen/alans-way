const test = require('node:test');
const assert = require('node:assert/strict');
const { createUnifiedController, TELEGRAM_REASON } = require('../src/unified-controller.cjs');

const row = (sessionId, id, role, text, timestamp) => ({ id, session_id: sessionId, role, content: text, timestamp, tool_calls: null, tool_name: null, finish_reason: role === 'assistant' ? 'stop' : null, display_kind: null });
const session = (id, source, extra = {}) => ({ id, source, user_id: null, title: `${id} title`, started_at: 1, last_active: 2, preview: '', pinned: false, archived: false, hidden: false, is_internal_child: false, ...extra });
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(check, why = 'condition') {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await tick();
  }
  throw new Error(`Timed out: ${why}`);
}

function fakeClient({ sessions = [], histories = {}, secret = '' } = {}) {
  const calls = [];
  return {
    calls, secret,
    async getMessages(id, { limit = 200, offset = 0 } = {}) {
      const rows = histories[id] || [], end = Math.max(0, rows.length - offset);
      return { data: rows.slice(Math.max(0, end - limit), end) };
    },
    async listSessions({ limit = 200, offset = 0, title, includeHidden } = {}) {
      calls.push({ method: 'listSessions', limit, offset, title, includeHidden });
      let rows = sessions.filter((s) => !title || s.title === title);
      if (!(title && includeHidden)) rows = rows.filter((s) => !s.hidden);
      return { data: rows.slice(offset, offset + limit), has_more: rows.length > offset + limit };
    },
  };
}

function fakeNative({ botChatId = 'local-bot', messages = [], secret = '' } = {}) {
  const calls = [];
  const state = {
    configured: true, status: 'ready', error: '', activeId: '', run: null,
    sessions: botChatId ? [{ id: botChatId, title: 'Bot Chat', source: 'local', shared: true }] : [],
    thread: null,
  };
  return {
    calls,
    activations: 0,
    get configured() { return state.configured; },
    getState: () => state,
    activate() { this.activations++; },
    async command(name, value = {}) {
      calls.push([name, value]);
      if (name === 'open') {
        state.activeId = value.sessionId;
        state.thread = { sessionId: value.sessionId, messages: messages.map((m) => ({ ...m })) };
      }
      if (name === 'send') {
        state.activeId = value.sessionId;
        state.thread ||= { sessionId: value.sessionId, messages: [] };
        state.thread.messages.push({ id: `local-${state.thread.messages.length + 1}`, role: 'user', text: value.text, ts: 100, state: 'queued' });
      }
      return { ok: true };
    },
    _state: state,
    _secret: secret,
  };
}

function fakeTimers() {
  const timers = [];
  return {
    timers,
    setInterval(fn, ms) { const timer = { fn, ms, cleared: false }; timers.push(timer); return timer; },
    clearInterval(timer) { if (timer) timer.cleared = true; },
  };
}

function controllerHarness({ sessions = [], histories = {}, bindings = {}, nativeMessages = [], secret = '' } = {}) {
  const botChatId = 'local-bot';
  const baseSessions = [session(botChatId, 'local', { title: 'Bot Chat', hidden: true }), ...sessions];
  const client = fakeClient({ sessions: baseSessions, histories, secret });
  const native = fakeNative({ botChatId, messages: nativeMessages, secret });
  const saved = [];
  const timerControl = fakeTimers();
  const states = [];
  const now = { ms: 1700000000000 };
  let visible = true;
  const controller = createUnifiedController({
    nativeChat: native,
    clientFor: () => client,
    getTelegramBinding: (botId) => bindings[botId]?.telegramSessionId || '',
    saveTelegramBinding: (botId, sessionId) => { saved.push([botId, sessionId]); bindings[botId] = { telegramSessionId: sessionId }; },
    windowVisible: () => visible,
    notify: (state) => states.push(state),
    timers: timerControl,
    intervalMs: 5000,
    now: () => now.ms,
  });
  return { controller, client, native, saved, states, timerControl, bindings, now, setVisible: (value) => { visible = value; controller.syncVisibility(); } };
}

async function ready(controller) {
  await until(() => controller.state()?.lanes['hermes-desktop'].health === 'live', 'unified controller ready');
}

test('Hermes controller messages merge with Telegram rows in time order and send delegates to Bot Chat', async () => {
  const h = controllerHarness({
    sessions: [session('telegram_1', 'telegram')],
    histories: { telegram_1: [row('telegram_1', 1, 'user', 'telegram first', 10), row('telegram_1', 3, 'assistant', 'telegram last', 30)] },
    nativeMessages: [
      { id: 2, role: 'assistant', text: 'hermes middle', ts: 20 },
      { id: 'local-9', role: 'user', text: 'hermes queued', ts: 40, state: 'queued' },
    ],
  });
  h.controller.show({ botId: '1001', botName: 'Atlas' });
  await ready(h.controller);
  const state = h.controller.state();
  assert.deepEqual(state.messages.map((m) => [m.lane, m.text, m.state]), [
    ['telegram', 'telegram first', 'sent'],
    ['hermes-desktop', 'hermes middle', 'sent'],
    ['telegram', 'telegram last', 'sent'],
    ['hermes-desktop', 'hermes queued', 'queued'],
  ]);
  assert.equal(state.messages[1].key, 'hermes:local-bot:2');
  assert.equal(state.sendVia, 'hermes-desktop');
  assert.equal(state.lanes.telegram.sendable, false);
  assert.equal(state.lanes.telegram.reason, TELEGRAM_REASON);

  await h.controller.command('send', { lane: 'hermes-desktop', text: 'hello bot' });
  assert.deepEqual(h.native.calls.filter(([name]) => name === 'send'), [['send', { sessionId: 'local-bot', text: 'hello bot' }]]);
  await assert.rejects(() => h.controller.command('send', { lane: 'telegram', text: 'no' }), /Sending via Telegram comes later/);
});

test('showing a prepared entry reopens its Bot Chat after native chat moved away', async () => {
  const h = controllerHarness({ nativeMessages: [{ id: 2, role: 'assistant', text: 'shared bot reply', ts: 20 }] });
  h.controller.show({ botId: '1001', botName: 'Atlas' });
  await ready(h.controller);
  assert.equal(h.native._state.activeId, 'local-bot');

  h.controller.hide();
  await h.native.command('open', { sessionId: 'api_other' });
  h.native._state.thread = { sessionId: 'api_other', messages: [] };
  h.controller.show({ botId: '1001', botName: 'Atlas' });

  assert.equal(h.native._state.activeId, 'local-bot');
  assert.deepEqual(h.controller.state().messages.map((m) => m.text), ['shared bot reply']);
});

test('an active Bot Chat reply makes the Hermes lane not sendable', async () => {
  const h = controllerHarness({ nativeMessages: [{ id: 2, role: 'assistant', text: 'before', ts: 20 }] });
  h.controller.show({ botId: '1001', botName: 'Atlas' });
  await ready(h.controller);
  h.native._state.run = { status: 'running', text: 'working', tool: '', messageId: 'msg-1' };
  h.controller.noteNative();

  const lane = h.controller.state().lanes['hermes-desktop'];
  assert.equal(lane.sendable, false);
  assert.equal(lane.reason, 'Wait for the reply, or stop it, before sending again.');
  assert.deepEqual(h.controller.state().streaming, { lane: 'hermes-desktop', text: 'working' });
  const sends = h.native.calls.filter(([name]) => name === 'send').length;
  await assert.rejects(() => h.controller.command('send', { lane: 'hermes-desktop', text: 'typed while busy' }), /Wait for the reply, or stop it/);
  assert.equal(h.native.calls.filter(([name]) => name === 'send').length, sends);
  await h.controller.command('stop', {});
  assert.deepEqual(h.native.calls.filter(([name]) => name === 'stop'), [['stop', { sessionId: 'local-bot' }]]);
});

test('a Telegram read failure leaves the Hermes lane live and keeps older Telegram rows', async () => {
  const histories = { telegram_1: [row('telegram_1', 1, 'user', 'kept telegram row', 10)] };
  const h = controllerHarness({
    sessions: [session('telegram_1', 'telegram')],
    histories,
    nativeMessages: [{ id: 2, role: 'assistant', text: 'hermes live', ts: 20 }],
  });
  h.controller.show({ botId: '1001', botName: 'Atlas' });
  await ready(h.controller);
  h.client.getMessages = async () => { throw Object.assign(new Error('down'), { code: 'unreachable' }); };
  h.controller.focus();
  await until(() => h.controller.state().lanes.telegram.health === 'offline', 'telegram offline');
  const state = h.controller.state();
  assert.equal(state.lanes['hermes-desktop'].health, 'live');
  assert.ok(state.messages.some((m) => m.lane === 'telegram' && m.text === 'kept telegram row'));
  assert.ok(state.messages.some((m) => m.lane === 'hermes-desktop' && m.text === 'hermes live'));
});

test('Telegram auto-binding happens only for exactly one candidate', async () => {
  for (const [count, expected] of [[0, ''], [1, 'telegram_1'], [2, '']]) {
    const sessions = Array.from({ length: count }, (_, i) => session(`telegram_${i + 1}`, 'telegram'));
    const h = controllerHarness({ sessions });
    h.controller.show({ botId: '1001', botName: 'Atlas' });
    await ready(h.controller);
    assert.equal(h.controller.state().lanes.telegram.health, expected ? 'live' : 'unavailable');
    assert.deepEqual(h.saved, expected ? [['1001', expected]] : []);
  }
});

test('an unbound visible pane re-lists Telegram candidates on refresh, auto-binds exactly one, and throttles the listing', async () => {
  const emerging = session('telegram_late', 'telegram', { hidden: true });
  const second = session('telegram_second', 'telegram', { hidden: true });
  const h = controllerHarness({ sessions: [emerging, second], histories: { telegram_late: [row('telegram_late', 1, 'user', 'late arrival', 10)] } });
  h.controller.show({ botId: '1001', botName: 'Atlas' });
  await ready(h.controller);
  assert.equal(h.controller.state().telegramBound, false);
  assert.deepEqual(h.controller.state().telegramCandidates, []);
  const listCount = () => h.client.calls.filter((call) => call.method === 'listSessions').length;

  emerging.hidden = false;
  second.hidden = false;
  h.now.ms += 30001;
  const before = listCount();
  h.timerControl.timers[0].fn();
  await until(() => h.controller.state().telegramCandidates?.length === 2, 'late Telegram candidates listed');
  assert.equal(h.controller.state().telegramBound, false, 'two candidates are never guessed');
  assert.deepEqual(h.saved, []);
  assert.ok(listCount() > before, 'the refresh tick listed candidates again');

  const listed = listCount();
  h.timerControl.timers[0].fn();
  await tick(); await tick();
  assert.equal(listCount(), listed, 'a second immediate tick is inside the throttle window');

  second.hidden = true;
  h.now.ms += 30001;
  h.timerControl.timers[0].fn();
  await until(() => h.controller.state().telegramBound === true, 'the only visible Telegram candidate auto-bound');
  assert.deepEqual(h.saved, [['1001', 'telegram_late']]);
  assert.equal(h.controller.state().lanes.telegram.health, 'live');
  assert.deepEqual(h.controller.state().messages.map((m) => m.text), ['late arrival']);
});

test('an existing Telegram binding is used without guessing and sendVia stays Hermes', async () => {
  const h = controllerHarness({
    sessions: [session('telegram_1', 'telegram'), session('telegram_2', 'telegram')],
    bindings: { 1001: { telegramSessionId: 'telegram_2' } },
    histories: { telegram_2: [row('telegram_2', 1, 'user', 'chosen', 10)] },
  });
  h.controller.show({ botId: '1001', botName: 'Atlas' });
  await ready(h.controller);
  const state = h.controller.state();
  assert.deepEqual(h.saved, []);
  assert.deepEqual(state.messages.map((m) => m.sessionId), ['telegram_2']);
  assert.equal(state.sendVia, 'hermes-desktop');
  await assert.rejects(() => h.controller.command('sendVia', { lane: 'telegram' }), /Sending via Telegram comes later/);
  await h.controller.command('sendVia', { lane: 'hermes-desktop' });
  assert.equal(h.controller.state().sendVia, 'hermes-desktop');
});

test('the projected state carries only the bound Telegram title, capped at 200 characters', async () => {
  const longTitle = `Launch ${'x'.repeat(240)}`;
  const h = controllerHarness({
    sessions: [session('telegram_1', 'telegram', { title: longTitle })],
    bindings: { 1001: { telegramSessionId: 'telegram_1' } },
  });
  h.controller.show({ botId: '1001', botName: 'Atlas' });
  await ready(h.controller);
  assert.equal(h.controller.state().telegramTitle, longTitle.slice(0, 200));
  assert.equal(h.controller.state().telegramTitle.length, 200);

  await h.controller.command('telegramBinding', { sessionId: '' });
  assert.equal(h.controller.state().telegramTitle, '');
});

test('a Telegram binding can be chosen, validated, and cleared', async () => {
  const h = controllerHarness({
    sessions: [session('telegram_1', 'telegram'), session('telegram_2', 'telegram', { title: 'Second Telegram' })],
    histories: { telegram_2: [row('telegram_2', 1, 'user', 'chosen telegram', 10)] },
  });
  h.controller.show({ botId: '1001', botName: 'Atlas' });
  await ready(h.controller);
  assert.equal(h.controller.state().telegramBound, false);
  assert.deepEqual(h.controller.state().telegramCandidates.map((candidate) => candidate.id), ['telegram_1', 'telegram_2']);
  assert.deepEqual(h.saved, []);

  await assert.rejects(() => h.controller.command('telegramBinding', { sessionId: 'telegram_missing' }), /Choose one of the Telegram chats listed/);
  await assert.rejects(() => h.controller.command('telegramBinding', { sessionId: 'not a session' }), /Choose one of the Telegram chats listed/);
  await assert.rejects(() => h.controller.command('telegramBinding', {}), /Choose one of the Telegram chats listed/);
  assert.deepEqual(h.saved, []);
  assert.equal(h.controller.state().telegramBound, false);

  await h.controller.command('telegramBinding', { sessionId: 'telegram_2' });
  assert.deepEqual(h.saved, [['1001', 'telegram_2']]);
  assert.equal(h.controller.state().telegramBound, true);
  assert.equal(h.controller.state().lanes.telegram.health, 'live');
  assert.deepEqual(h.controller.state().messages.filter((message) => message.lane === 'telegram').map((message) => message.text), ['chosen telegram']);

  await h.controller.command('telegramBinding', { sessionId: '' });
  assert.deepEqual(h.saved, [['1001', 'telegram_2'], ['1001', '']]);
  assert.equal(h.controller.state().telegramBound, false);
  assert.equal(h.controller.state().lanes.telegram.health, 'unavailable');
  assert.equal(h.controller.state().messages.some((message) => message.lane === 'telegram'), false);
  assert.deepEqual(h.controller.state().telegramCandidates.map((candidate) => candidate.id), ['telegram_1', 'telegram_2']);
});

test('the refresh timer follows pane and window visibility with injected timers', async () => {
  const h = controllerHarness({ sessions: [session('telegram_1', 'telegram')] });
  h.controller.show({ botId: '1001', botName: 'Atlas' });
  await ready(h.controller);
  assert.equal(h.timerControl.timers.length, 1);
  assert.equal(h.timerControl.timers[0].ms, 5000);
  assert.equal(h.timerControl.timers[0].cleared, false);
  const before = h.native.activations;
  h.timerControl.timers[0].fn();
  assert.ok(h.native.activations > before, 'a tick revalidates the native lane too');

  h.controller.hide();
  assert.equal(h.timerControl.timers[0].cleared, true);
  h.controller.show({ botId: '1001', botName: 'Atlas' });
  assert.equal(h.timerControl.timers.length, 2);
  h.setVisible(false);
  assert.equal(h.timerControl.timers[1].cleared, true);
  h.setVisible(true);
  assert.equal(h.timerControl.timers.length, 3);
  h.controller.stop();
  assert.equal(h.timerControl.timers[2].cleared, true);
});

test('projected state carries no client secret or native secret field', async () => {
  const secret = 'test-api-key-0123456789abcdef0123456789abcdef';
  const h = controllerHarness({
    secret,
    sessions: [session('telegram_1', 'telegram')],
    histories: { telegram_1: [row('telegram_1', 1, 'user', 'safe', 1)] },
    nativeMessages: [{ id: 1, role: 'assistant', text: 'safe too', ts: 2 }],
  });
  h.controller.show({ botId: '1001', botName: 'Atlas' });
  await ready(h.controller);
  const json = JSON.stringify(h.controller.state());
  assert.equal(json.includes(secret), false);
  assert.equal(Object.hasOwn(h.controller.state().lanes.telegram, 'sessionId'), false);
  assert.equal(Object.hasOwn(h.controller.state().lanes['hermes-desktop'], 'sessionId'), false);
});
