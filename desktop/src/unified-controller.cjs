'use strict';
// One bot's unified thread: Telegram history read through the Hermes store,
// the shared Bot Chat lane owned by native-chat's controller, and the small
// amount of per-bot binding/visibility state needed to project them together.
const { mergeThread, defaultSendLane } = require('./unified-thread.cjs');
const { createUnifiedHermesStore } = require('./unified-hermes-store.cjs');

const BOT_CHAT = 'Bot Chat';
const SESSION_ID = /^[\w.-]{1,128}$/;
const BOT_ID = /^[\w-]{1,100}$/;
const TELEGRAM_REASON = 'Sending via Telegram comes later.';
const ACTIVE_RUN_REASON = 'Wait for the reply, or stop it, before sending again.';
const NATIVE_REASON = 'Native chat is not part of this thread yet.';
const CANDIDATE_REFRESH_MS = 30000;
const str = (value, max = 200) => typeof value === 'string' ? value.slice(0, max) : '';
const validSession = (value) => SESSION_ID.test(String(value || ''));
const publicCandidate = (candidate) => ({
  id: str(candidate?.id, 128),
  title: str(candidate?.title, 200) || 'Telegram chat',
  lastActive: Number(candidate?.lastActive) || 0,
});
const publicCandidates = (rows) => (Array.isArray(rows) ? rows : []).map(publicCandidate).filter((candidate) => validSession(candidate.id));
const telegramTitle = (candidates, sessionId) => str((Array.isArray(candidates) ? candidates : []).find((candidate) => candidate?.id === sessionId)?.title, 200);

function unifiedKey(sessionId, id) {
  return `hermes:${sessionId}:${id}`;
}

function parseUnifiedKey(key) {
  const text = str(key, 300);
  if (!text.startsWith('hermes:')) return null;
  const rest = text.slice(7), at = rest.indexOf(':');
  if (at <= 0 || at === rest.length - 1) return null;
  const sessionId = rest.slice(0, at), localId = rest.slice(at + 1);
  return validSession(sessionId) && /^[\w.-]{1,128}$/.test(localId) ? { sessionId, localId } : null;
}

function createUnifiedController({
  nativeChat,
  clientFor = () => nativeChat?.reader?.() || null,
  storeFactory = createUnifiedHermesStore,
  getTelegramBinding = () => '',
  saveTelegramBinding = () => {},
  windowVisible = () => true,
  notify = () => {},
  intervalMs = 10000,
  pageSize = 200,
  now = Date.now,
  timers = { setInterval: (...args) => setInterval(...args), clearInterval: (timer) => clearInterval(timer) },
} = {}) {
  if (!nativeChat) throw new Error('A native chat controller is required.');
  let current = null, timer = null, generation = 0;

  const paneVisible = () => !!current?.shown && windowVisible() === true;
  function syncTimer() {
    const want = paneVisible();
    if (want && !timer) {
      timer = timers.setInterval(() => refreshVisible({ includeNative: true }), intervalMs);
      timer?.unref?.();
    } else if (!want && timer) {
      timers.clearInterval(timer);
      timer = null;
    }
  }
  const projectKey = (sessionId) => (message) => message && ['user', 'assistant'].includes(message.role) && typeof message.text === 'string' && {
    key: unifiedKey(sessionId, message.id),
    lane: 'hermes-desktop',
    sessionId,
    rowId: message.id,
    role: message.role,
    text: message.text,
    ts: Number(message.ts) || 0,
    state: message.state || 'sent',
  };

  function nativeHealth(nativeState, entry) {
    if (!nativeChat.configured) return { health: 'unavailable', reason: 'Set up native chat first.' };
    if (!entry.botChatId) {
      return entry.preparing ? { health: 'syncing' } : { health: 'unavailable', reason: 'No shared Bot Chat conversation was found.' };
    }
    if (nativeState.status === 'ready') return { health: 'live' };
    if (nativeState.status === 'unauthorized') return { health: 'signin' };
    if (['unreachable', 'error'].includes(nativeState.status)) return { health: 'offline' };
    if (nativeState.status === 'unconfigured') return { health: 'unavailable', reason: 'Set up native chat first.' };
    return { health: 'syncing' };
  }

  function project() {
    if (!current) return null;
    const entry = current, nativeState = nativeChat.getState();
    const thread = entry.botChatId && nativeState.activeId === entry.botChatId ? nativeState.thread : null;
    const hermesMessages = (thread?.messages || []).map(projectKey(entry.botChatId)).filter(Boolean);
    const storeState = entry.store?.snapshot() || null;
    const telegramMessages = (storeState?.messages || []).filter((message) => message.lane === 'telegram');
    const messages = mergeThread({ telegram: telegramMessages, 'hermes-desktop': hermesMessages });
    const hermes = nativeHealth(nativeState, entry);
    const running = entry.botChatId && nativeState.activeId === entry.botChatId ? nativeState.run : null;
    const hermesSendable = !!entry.botChatId && nativeChat.configured && hermes.health !== 'unavailable' && !running;
    const telegramHealth = storeState?.lanes?.telegram?.health || (entry.telegramSessionId ? 'syncing' : 'unavailable');
    const lanes = {
      telegram: { health: telegramHealth, sendable: false, reason: TELEGRAM_REASON },
      'hermes-desktop': { health: hermes.health, sendable: hermesSendable, ...(running ? { reason: ACTIVE_RUN_REASON } : hermes.reason ? { reason: hermes.reason } : {}) },
      native: { health: 'unavailable', sendable: false, reason: NATIVE_REASON },
    };
    const sendable = { 'hermes-desktop': hermesSendable };
    const sendVia = entry.sendVia && lanes[entry.sendVia]?.sendable ? entry.sendVia : defaultSendLane(messages, sendable);
    return {
      botId: entry.botId,
      botName: entry.botName,
      messages,
      lanes,
      sendVia,
      streaming: running ? { lane: 'hermes-desktop', text: str(running.text, 100000) } : null,
      telegramBound: !!entry.telegramSessionId,
      telegramTitle: entry.telegramSessionId ? str(entry.telegramTitle, 200) : '',
      // null until the server has listed them, so the pane never claims there are none while still loading.
      telegramCandidates: entry.telegramCandidates,
    };
  }

  function push() {
    syncTimer();
    notify(project());
  }

  function openEntryBotChat(entry) {
    if (!entry?.botChatId || nativeChat.getState().activeId === entry.botChatId) return;
    try { Promise.resolve(nativeChat.command('open', { sessionId: entry.botChatId })).catch(() => {}); } catch {}
  }

  function refreshTelegramCandidates(entry, token) {
    if (!entry || entry.telegramSessionId || entry.bindingBusy || entry.candidateScanning) return;
    const at = now();
    if (at - (entry.candidateScanAt || 0) < CANDIDATE_REFRESH_MS) return;
    entry.candidateScanAt = at;
    entry.candidateScanning = true;
    (async () => {
      let read;
      try { read = await readTelegramCandidates(entry); } catch { return; }
      if (!current || token !== generation || current.botId !== entry.botId || entry.bindingBusy) return;
      if (!read.client) return;
      entry.telegramCandidates = read.candidates;
      if (!entry.telegramSessionId && read.candidates.length === 1) {
        entry.telegramSessionId = read.candidates[0].id;
        entry.telegramTitle = telegramTitle(read.candidates, entry.telegramSessionId);
        try { saveTelegramBinding(entry.botId, entry.telegramSessionId); } catch {}
        entry.store = storeFactory({ client: read.client, bindings: { telegramSessionId: entry.telegramSessionId }, pageSize });
      }
      push();
      if (entry.telegramSessionId && entry.store) {
        await entry.store.refresh();
        if (current === entry && token === generation) push();
      }
    })().finally(() => { entry.candidateScanning = false; });
  }

  function refreshVisible({ includeNative = false } = {}) {
    if (!paneVisible() || !current) return;
    openEntryBotChat(current);
    if (includeNative) {
      nativeChat.activate?.();
      refreshTelegramCandidates(current, generation);
    }
    const store = current.store;
    if (!store) { push(); return; }
    store.refresh().then(push, push);
    push();
  }

  async function prepare(entry, token) {
    entry.preparing = true;
    push();
    try {
      await Promise.resolve(nativeChat.command('refresh', {})).catch(() => {});
      const client = clientFor();
      let candidates = null;
      if (client) {
        entry.candidateScanAt = now();
        try { candidates = await storeFactory({ client, bindings: {}, pageSize }).candidates(); } catch { candidates = null; }
      }
      if (!current || token !== generation || current.botId !== entry.botId) return;
      entry.telegramCandidates = candidates ? publicCandidates(candidates.telegram) : null;
      const listed = candidates?.['hermes-desktop'] || [];
      const shared = listed.find((session) => session.title === BOT_CHAT && validSession(session.id));
      const remembered = (nativeChat.getState().sessions || []).find((session) => session.shared && validSession(session.id));
      entry.botChatId = shared?.id || remembered?.id || '';
      if (entry.botChatId) await Promise.resolve(nativeChat.command('open', { sessionId: entry.botChatId })).catch(() => {});
      let telegramSessionId = validSession(getTelegramBinding(entry.botId)) ? str(getTelegramBinding(entry.botId), 128) : '';
      if (!telegramSessionId && candidates?.telegram?.length === 1 && validSession(candidates.telegram[0].id)) {
        telegramSessionId = str(candidates.telegram[0].id, 128);
        try { saveTelegramBinding(entry.botId, telegramSessionId); } catch {}
      }
      entry.telegramSessionId = telegramSessionId;
      entry.telegramTitle = telegramTitle(candidates?.telegram, telegramSessionId);
      entry.store = client ? storeFactory({ client, bindings: { telegramSessionId }, pageSize }) : null;
      entry.prepared = true;
      if (entry.store) await entry.store.refresh();
    } finally {
      if (current === entry) {
        entry.preparing = false;
        push();
      }
    }
  }

  function show({ botId, botName = '' } = {}) {
    botId = str(botId, 100);
    if (!BOT_ID.test(botId)) throw new Error('Unknown bot.');
    if (current?.botId === botId) {
      current.botName = str(botName, 200) || current.botName;
      current.shown = true;
      if (!current.prepared && !current.preparing) prepare(current, generation).catch(() => {});
      refreshVisible();
      push();
      return;
    }
    generation++;
    if (timer) { timers.clearInterval(timer); timer = null; }
    current = { botId, botName: str(botName, 200), shown: true, store: null, botChatId: '', telegramSessionId: '', telegramTitle: '', telegramCandidates: null, sendVia: '', preparing: false, prepared: false, running: false, bindingBusy: false };
    prepare(current, generation).catch(() => {});
  }

  function hide() {
    if (!current) return;
    current.shown = false;
    syncTimer();
  }

  function syncVisibility() {
    syncTimer();
    if (paneVisible()) refreshVisible();
  }

  function noteNative() {
    if (!current) return;
    const state = nativeChat.getState();
    const running = current.botChatId && state.activeId === current.botChatId && !!state.run;
    if (current.running && !running) refreshVisible();
    current.running = running;
    push();
  }

  async function readTelegramCandidates(entry) {
    const client = clientFor();
    if (!client) return { client: null, candidates: [] };
    const reader = entry.store || storeFactory({ client, bindings: {}, pageSize });
    const groups = await reader.candidates();
    return { client, candidates: publicCandidates(groups?.telegram) };
  }

  async function setTelegramBinding(value) {
    const entry = current, token = generation;
    if (!entry) throw new Error('Open a unified chat first.');
    if (entry.bindingBusy) throw new Error('The Telegram chat binding is already changing.');
    if (typeof value.sessionId !== 'string') throw new Error('Choose one of the Telegram chats listed.');
    const requested = value.sessionId;
    if (requested && !validSession(requested)) throw new Error('Choose one of the Telegram chats listed.');
    const wanted = str(requested, 128);
    entry.bindingBusy = true;
    try {
      let read;
      try { read = await readTelegramCandidates(entry); }
      catch { throw new Error('Telegram chats could not be listed right now.'); }
      if (!current || token !== generation || current.botId !== entry.botId) throw new Error('Open a unified chat first.');
      if (wanted) {
        if (!read.client) throw new Error('Hermes is not connected right now.');
        if (!read.candidates.some((candidate) => candidate.id === wanted)) throw new Error('Choose one of the Telegram chats listed.');
      }
      saveTelegramBinding(entry.botId, wanted);
      entry.telegramSessionId = wanted;
      entry.telegramTitle = telegramTitle(read.candidates, wanted);
      entry.telegramCandidates = read.candidates;
      entry.store = read.client ? storeFactory({ client: read.client, bindings: { telegramSessionId: wanted }, pageSize }) : null;
      push();
      if (entry.store) await entry.store.refresh();
      if (current === entry && token === generation) push();
      return { ok: true };
    } finally {
      entry.bindingBusy = false;
    }
  }

  async function send({ lane, text }) {
    if (lane !== 'hermes-desktop') throw new Error(lane === 'telegram' ? TELEGRAM_REASON : 'That lane cannot send yet.');
    const state = project();
    if (!state?.lanes['hermes-desktop'].sendable) throw new Error(state?.lanes['hermes-desktop'].reason || 'Hermes cannot send right now.');
    const result = await nativeChat.command('send', { sessionId: current.botChatId, text: typeof text === 'string' ? text : '' });
    push();
    return result;
  }

  function keyCommand(name, key) {
    const parsed = parseUnifiedKey(key);
    if (!parsed || !current || parsed.sessionId !== current.botChatId) throw new Error('That message is not available.');
    return nativeChat.command(name, { sessionId: parsed.sessionId, localId: parsed.localId });
  }

  async function command(name, value = {}) {
    if (!current) throw new Error('Open a unified chat first.');
    switch (name) {
      case 'send': return send(value);
      case 'telegramBinding': return setTelegramBinding(value);
      case 'sendVia': {
        const lane = str(value.lane, 40);
        if (!project()?.lanes[lane]?.sendable) throw new Error(lane === 'telegram' ? TELEGRAM_REASON : 'That lane cannot send yet.');
        current.sendVia = lane;
        push();
        return { ok: true };
      }
      case 'retry': return keyCommand('retry', value.key);
      case 'delete': return keyCommand('cancel', value.key);
      case 'cancel': return keyCommand('cancel', value.key);
      case 'stop': return nativeChat.command('stop', { sessionId: current.botChatId });
      case 'copy': return nativeChat.command('copy', { text: value.text });
      case 'open-link': return nativeChat.command('open-link', { url: value.url });
      default: throw new Error('Unknown unified chat command.');
    }
  }

  return {
    show,
    hide,
    syncVisibility,
    focus: () => { if (paneVisible()) { nativeChat.activate?.(); refreshVisible(); } },
    noteNative,
    state: project,
    command,
    reload() {
      if (!current) return;
      generation++;
      current.store = null;
      current.botChatId = '';
      current.prepared = false;
      prepare(current, generation).catch(() => {});
    },
    stop() {
      generation++;
      if (timer) { timers.clearInterval(timer); timer = null; }
      if (current) current.shown = false;
    },
  };
}

module.exports = { createUnifiedController, parseUnifiedKey, TELEGRAM_REASON };
