const { ipcRenderer, contextBridge } = require('electron');
const { firstLink, scanLinks } = require('./link-share.cjs');
const { contractHolds, createContractMonitor } = require('./telegram-contract.cjs');

// Read only the API worker's actual chat-action updates. Do not infer work from
// outgoing messages, previews, unread counts, or the persisted Telegram cache.
// Upstream: src/api/gramjs/worker/connector.ts and updates/mtpUpdateHandler.ts
// https://github.com/Ajaxy/telegram-tt
let activityAccountId = '', activityConnected = false, activitySequence = 0;
const seenLinks = new Map(), sentLinkIds = new Set();
let linksAccountId = '';
let activityWorkerReady = false, activityNetworkReady = true, activityRuntimeAccount = '';
const telegramActions = new Set(['typing', 'recordVideo', 'uploadVideo', 'recordAudio', 'uploadAudio', 'uploadPhoto',
  'uploadFile', 'chooseLocation', 'chooseContact', 'playingGame', 'recordRound', 'uploadRound', 'chooseSticker', 'watchingAnimations']);

function sendActivity(type, details = {}) {
  if (!activityAccountId) return;
  ipcRenderer.send('telegram:activity', { version: 1, source: 'telegram-web-a-worker', accountId: activityAccountId,
    observedAt: Date.now(), sequence: ++activitySequence, type, ...details });
}
function isActivityAvailable() {
  return activityConnected && activityWorkerReady && activityNetworkReady && navigator.onLine !== false &&
    (!activityRuntimeAccount || activityRuntimeAccount === activityAccountId);
}
function publishActivityAvailability() { sendActivity(isActivityAvailable() ? 'ready' : 'unavailable'); }

// "Working" indicator: a soft green glow orbiting the text-box border of the
// open bot chat. The typing signal tracks Telegram's own .typing-status
// element in the chat header — it exists exactly while Telegram's native
// typing animation does. Local agent-tab work arrives separately on
// workspace:bot-activity, since it emits no chat action.
let workActivity = {}, botChatIds = new Set();
let middleObserver, middleObserved, composerObserver, composerObserved;
function nativeTyping() { return !!document.querySelector('#MiddleColumn .typing-status'); }
function watchTypingStatus() {
  const column = document.getElementById('MiddleColumn');
  if (!column) return;
  if (middleObserver) {
    if (middleObserved === column) return;
    middleObserver.disconnect();
  }
  let was = nativeTyping();
  middleObserver = new MutationObserver(() => {
    const is = nativeTyping();
    if (is !== was) { was = is; renderAgentBubble(); }
  });
  middleObserver.observe(column, { childList: true, subtree: true });
  middleObserved = column;
}
function clearRing() {
  document.querySelector('.hw-work-ring')?.remove();
  if (composerObserved) { composerObserver?.disconnect(); composerObserved = null; }
}
function renderAgentBubble() {
  const chatId = location.hash.slice(1).split('_')[0] || '';
  const typing = nativeTyping() && botChatIds.has(chatId);
  const working = Object.hasOwn(workActivity, chatId);
  if (!chatId || (!typing && !working)) { clearRing(); return; }
  const composer = document.querySelector('#MiddleColumn .Composer, .Composer');
  if (!composer) { clearRing(); return; }
  if (composerObserved !== composer) {
    composerObserver?.disconnect();
    composerObserver = new ResizeObserver(() => renderAgentBubble());
    composerObserver.observe(composer);
    composerObserved = composer;
  }
  let ring = document.querySelector('.hw-work-ring');
  if (!ring) {
    ring = document.createElement('div');
    ring.className = 'hw-work-ring';
    document.body.append(ring);
  }
  const rect = composer.getBoundingClientRect();
  ring.style.left = `${Math.round(rect.left - 5)}px`;
  ring.style.top = `${Math.round(rect.top - 5)}px`;
  ring.style.width = `${Math.round(rect.width + 10)}px`;
  ring.style.height = `${Math.round(rect.height + 10)}px`;
  ring.title = typing ? 'Bot is typing in Telegram' : 'Bot is working in a workspace tab';
}
function receiveTelegramActivity(update) {
  if (!update || typeof update !== 'object') return;
  switch (update.type) {
    case 'ready': activityWorkerReady = true; break;
    case 'unavailable': activityWorkerReady = false; break;
    case 'connection': activityNetworkReady = update.ready === true; break;
    case 'account':
      if (!/^\d{1,20}$/.test(update.accountId)) return;
      activityRuntimeAccount = update.accountId;
      activityWorkerReady = true;
      break;
    case 'logout':
      activityWorkerReady = false; activityRuntimeAccount = ''; activityConnected = false;
      break;
    case 'action':
      if (!isActivityAvailable() || !/^\d{1,20}$/.test(update.botId) || update.actorId !== update.botId ||
        (update.action !== 'cancel' && !telegramActions.has(update.action))) return;
      sendActivity('action', { botId: update.botId, actorId: update.actorId, action: update.action });
      renderAgentBubble();
      return;
    default: return;
  }
  publishActivityAvailability();
}

if (location.origin === 'https://web.telegram.org' && location.pathname.startsWith('/a/')) {
  try {
    // Runs synchronously before page scripts construct the Worker. Passing this
    // one callback keeps IPC and Node APIs out of Telegram's main world entirely.
    contextBridge.executeInMainWorld({ args: [receiveTelegramActivity], func: (report) => {
      const OriginalWorker = window.Worker;
      if (typeof OriginalWorker !== 'function') return;
      window.Worker = new Proxy(OriginalWorker, {
        construct(Target, args, NewTarget) {
          const worker = Reflect.construct(Target, args, NewTarget);
          let url;
          try { url = new URL(String(args[0]), location.href); } catch { return worker; }
          if (url.origin !== 'https://web.telegram.org' || !url.pathname.startsWith('/a/')) return worker;
          let isApiWorker = false;
          const emit = (value) => { try { report(value); } catch {} };
          worker.addEventListener('message', (event) => {
            // Ignore script-dispatched events; real Worker messages are trusted.
            if (!event.isTrusted || !Array.isArray(event.data?.payloads)) return;
            for (const payload of event.data.payloads) {
              if (payload?.type !== 'updates' || !Array.isArray(payload.updates)) continue;
              for (const update of payload.updates) {
                if (!update || typeof update !== 'object') continue;
                switch (update['@type']) {
                  case 'updateApiReady':
                    isApiWorker = true; emit({ type: 'ready' }); break;
                  case 'updateConnectionState':
                    isApiWorker = true;
                    emit({ type: 'connection', ready: update.connectionState === 'connectionStateReady' });
                    break;
                  case 'updateCurrentUser':
                    isApiWorker = true;
                    emit({ type: 'account', accountId: String(update.currentUser?.id || '') });
                    break;
                  case 'updateAuthorizationState':
                    isApiWorker = true;
                    if (update.authorizationState !== 'authorizationStateReady') emit({ type: 'logout' });
                    break;
                  case 'updateChatTypingStatus': {
                    isApiWorker = true;
                    const botId = update.id, actorId = update.peerId;
                    // Private-chat updates identify the same user as chat and
                    // actor. Groups or another participant cannot activate a bot.
                    if (typeof botId !== 'string' || botId !== actorId || !/^\d{1,20}$/.test(botId)) break;
                    emit({ type: 'ready' });
                    emit({ type: 'action', botId, actorId, action: update.typingStatus === undefined ? 'cancel' : update.typingStatus?.type });
                    break;
                  }
                }
              }
            }
          });
          worker.addEventListener('error', () => { if (isApiWorker) emit({ type: 'unavailable' }); });
          const terminate = worker.terminate;
          worker.terminate = function (...values) {
            if (isApiWorker) emit({ type: 'unavailable' });
            return Reflect.apply(terminate, this, values);
          };
          return worker;
        },
      });
    } });
  } catch { activityWorkerReady = false; }
}
const CSS = `
  :root, body { color-scheme: dark !important; --color-background: #09090a !important; --color-background-secondary: #151516 !important; --color-background-secondary-accent: #242425 !important; --color-text: #e8e8e8 !important; --color-text-secondary: #858588 !important; --color-primary: #bcbcc2 !important; --color-message-meta: #939396 !important; --color-message-background: #262627 !important; --color-own-message-background: #555558 !important; }
  html, body, #root, #Main, .MiddleColumn, .messages-layout, .messages-container, .MessageList { background-color: #09090a !important; background-image: none !important; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif !important; }
  .Message .message-content { background: #252526 !important; border-radius: 18px !important; color: #e8e8eb !important; box-shadow: none !important; }
  .Message.own .message-content { background: #555558 !important; }
  .Message .message-content::before, .Message .message-content::after, .Message .svg-appendix { display: none !important; }
  .Composer .composer-wrapper, .Composer .message-input-wrapper, .Composer .input-message-input { background: #29292b !important; color: #ededf0 !important; }
  .Composer, .Composer .composer-wrapper, .Composer .message-input-wrapper, .Composer .input-message-container, .Composer .input-message-input { border-radius: 28px !important; }
  .Composer .input-message-container { background: #29292b !important; }
  .Composer .svg-appendix { display: none !important; }
  .messages-container { --pattern-color: transparent !important; }
  body.hw-chat #LeftColumn { display: none !important; }
  body.hw-chat #MiddleColumn { width: 100% !important; max-width: none !important; flex: 1 !important; transform: none !important; margin: 0 !important; opacity: 1 !important; }
  body.hw-chat #Main { display: flex !important; width: 100% !important; }
  body.hw-chat #MiddleColumn .MiddleHeader { display: none !important; }
  body.hw-chat #MiddleColumn > [class*="background"], body.hw-chat #MiddleColumn > .bg-pattern, body.hw-chat #MiddleColumn > .bg-image { display: none !important; }
  body.hw-chat .messages-layout, body.hw-chat .middle-column-container { max-width: none !important; }
  body.hw-chat .message-list-item { max-width: 100% !important; }
  body.hw-chat .Composer { width: calc(100% - 24px) !important; max-width: none !important; margin: 0 12px 10px !important; }
  #auth-qr-form, #auth-phone-number-form { max-width: calc(100vw - 38px) !important; }
  @property --hw-oa { syntax: '<angle>'; inherits: false; initial-value: 0deg; }
  .hw-work-ring { position: fixed; z-index: 55; pointer-events: none; border-radius: 34px; padding: 2.5px;
    background: conic-gradient(from var(--hw-oa), transparent 0deg, transparent 262deg, rgba(168,233,204,.18) 305deg, #a8e9cc 335deg, rgba(168,233,204,.25) 350deg, transparent 360deg);
    -webkit-mask: linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0); -webkit-mask-composite: xor; mask-composite: exclude;
    animation: hwOrbit 2.7s linear infinite; filter: drop-shadow(0 0 7px rgba(168,233,204,.5)); }
  @keyframes hwOrbit { to { --hw-oa: 360deg; } }
`;
let busy = false, db, previous = '', timer, heartbeat, dbDiag = 'init', lastFingerprint = '', knownBotIds = [];
const avatarCache = new Map(), contract = createContractMonitor();
function readDatabase() {
  return new Promise((resolve) => {
    if (db) return read(db);
    const request = indexedDB.open('tt-data');
    // The wrapper never creates or upgrades Telegram's database.
    request.onupgradeneeded = () => { request.transaction.abort(); dbDiag = 'upgradeneeded'; resolve(null); };
    request.onerror = () => { dbDiag = 'open-error'; resolve(null); };
    request.onblocked = () => { dbDiag = 'open-blocked'; };
    request.onsuccess = () => { db = request.result; db.onversionchange = () => { db.close(); db = null; }; read(db); };
    function read(database) {
      if (!database.objectStoreNames.contains('store')) { dbDiag = `no-store:${[...database.objectStoreNames].join('|')}`; return resolve(null); }
      const slot = new URL(location.href).searchParams.get('account');
      const key = slot && slot !== '1' ? `tt-global-state_${slot}` : 'tt-global-state';
      const get = database.transaction('store', 'readonly').objectStore('store').get(key);
      get.onsuccess = () => { dbDiag = get.result ? 'ok' : `empty:${key}`; resolve(get.result || null); };
      get.onerror = () => { dbDiag = 'get-error'; resolve(null); };
    }
  });
}
async function sync() {
  if (busy || location.origin !== 'https://web.telegram.org' || !location.pathname.startsWith('/a/')) return;
  busy = true;
  try {
    const cached = await readDatabase();
    const authVisible = !!document.querySelector('#auth-pages, #auth-qr-form, #auth-phone-number-form');
    const hasLeftColumn = !!document.getElementById('LeftColumn');
    // Telegram Web A is third-party. If its database shape or anchors move, say
    // so rather than quietly showing an empty bot list.
    const loggedIn = !!cached?.currentUserId;
    const holds = contractHolds({ dbDiag, cached, authVisible, hasLeftColumn });
    if (contract.observe(holds, { full: holds && loggedIn && !authVisible && !cached?.passcode?.isScreenLocked, loggedIn })) {
      const broken = { status: 'layout-changed', accountId: '', bots: [], selectedId: '', diagnostics: { dbDiag, storeKeys: cached ? Object.keys(cached) : [], hasLeftColumn } };
      const brokenSignature = JSON.stringify(broken);
      if (brokenSignature !== previous) { previous = brokenSignature; lastFingerprint = ''; ipcRenderer.send('telegram:catalog', broken); }
      return;
    }
    const locked = cached?.passcode?.isScreenLocked;
    const status = locked ? 'locked' : authVisible ? 'login' : cached?.currentUserId ? 'connected' : 'loading';
    const nextAccountId = cached?.currentUserId ? String(cached.currentUserId) : '';
    // Message ids and scan watermarks belong to one account. Reusing them can open the next
    // account's history or suppress its new links; a blank id while loading is not a switch.
    if (nextAccountId && nextAccountId !== linksAccountId) {
      seenLinks.clear(); sentLinkIds.clear();
      linksAccountId = nextAccountId;
    }
    activityAccountId = nextAccountId;
    activityConnected = status === 'connected';
    const users = cached?.users?.byId || {};
    const chats = cached?.chats?.byId || {};
    const links = [...document.querySelectorAll('#LeftColumn a[href]')];
    const lastIdOf = (id) => chats[id]?.lastMessageId || cached?.chats?.lastMessageIds?.all?.[id];
    // Cheap fingerprint of everything the packet derives from. When it matches
    // the previous poll the bot list, avatars and link scan are skipped.
    const fingerprint = JSON.stringify([status, activityAccountId, links.length, location.hash, Object.keys(users).length, Object.keys(chats).length,
      links.filter((link) => link.closest('.selected')).map((link) => link.hash), links.map((link) => { const img = link.querySelector('img'); return img?.complete && img.naturalWidth ? (img.currentSrc || img.src).slice(-48) : ''; }),
      knownBotIds.map((id) => [id, lastIdOf(id), cached?.messages?.byChatId?.[id]?.byId?.[lastIdOf(id)]?.content?.text?.text?.length, cached?.messages?.byChatId?.[id]?.threadsById?.[-1]?.readState?.unreadCount, users[id]?.firstName, users[id]?.lastName])]);
    if (fingerprint === lastFingerprint) { watchTypingStatus(); publishActivityAvailability(); renderAgentBubble(); return; }
    const bots = [];
    for (const user of Object.values(users)) {
      if (!(user?.isBot === true || user?.type === 'userTypeBot' || user?.type === 'bot') || !chats[user.id]) continue;
      const username = user.usernames?.find((item) => item.isActive)?.username || user.username || '';
      const link = links.find(el => el.hash?.slice(1).split('_')[0] === String(user.id));
      const row = link?.closest('.Chat, .ListItem') || link;
      const lastId = lastIdOf(user.id);
      const last = cached.messages?.byChatId?.[user.id]?.byId?.[lastId];
      if (status === 'connected') scanLinks({ userId: user.id, byId: cached.messages?.byChatId?.[user.id]?.byId,
        lastId, currentUserId: cached?.currentUserId, seen: seenLinks, sent: sentLinkIds,
        send: (value) => ipcRenderer.send('telegram:link', value) });
      bots.push({ id: String(user.id), isBot: true, name: [user.firstName, user.lastName].filter(Boolean).join(' ') || username || 'Telegram bot', username,
        unread: cached?.messages?.byChatId?.[user.id]?.threadsById?.[-1]?.readState?.unreadCount || 0, preview: row?.querySelector('.last-message, .subtitle')?.textContent?.trim() || last?.content?.text?.text || '', avatar: avatarFor(row?.querySelector('.Avatar img, .avatar img, img')), lastId: Number(lastId) || 0 });
    }
    knownBotIds = bots.map((bot) => bot.id);
    lastFingerprint = fingerprint;
    const selectedLink = links.find(el => el.closest('.selected'));
    const selectedId = selectedLink?.hash?.slice(1).split('_')[0] || location.hash.slice(1).split('_')[0];
    const selectedBot = bots.some((bot) => bot.id === selectedId);
    document.body.classList.toggle('hw-chat', status === 'connected');
    // Keep the native list filtered too, when visible during initial sync.
    botChatIds = new Set(bots.map((bot) => bot.id));
    links.forEach((link) => {
      const id = link.hash?.slice(1).split('_')[0];
      const row = link.closest('.Chat, .ListItem') || link;
      row.style.display = botChatIds.has(id) ? '' : 'none';
    });
    watchTypingStatus();
    const packet = { status, accountId: cached?.currentUserId ? String(cached.currentUserId) : '', bots, selectedId: selectedBot ? selectedId : '',
      diagnostics: { userCount: Object.keys(users).length, botCount: Object.values(users).filter(user => user?.isBot === true || user?.type === 'userTypeBot' || user?.type === 'bot').length, chatCount: Object.keys(chats).length,
        chatNodes: links.length, storeKeys: cached ? Object.keys(cached) : [], lastIds: bots.map(bot => [bot.id, chats[bot.id]?.lastMessageId || 0]), dbDiag,
        agentBubble: !!document.querySelector('.hw-work-ring'), nativeTyping: nativeTyping(), workBots: Object.keys(workActivity), openChat: location.hash.slice(1).split('_')[0] || '',
        userFields: Object.keys(Object.values(users)[0] || {}), usersFields: Object.keys(cached?.users || {}), chatsFields: Object.keys(cached?.chats || {}) } };
    const signature = JSON.stringify(packet);
    if (signature !== previous) { previous = signature; ipcRenderer.send('telegram:catalog', packet); }
    publishActivityAvailability();
    renderAgentBubble();
  } catch {} finally { busy = false; }
}
// Re-encoding every avatar each poll was the costliest part of a poll; the
// picture only changes when the <img> source does.
function avatarFor(image) {
  if (!image?.complete || !image.naturalWidth) return '';
  const src = image.currentSrc || image.src;
  if (!avatarCache.has(src)) {
    let data = '';
    try { const canvas = document.createElement('canvas'); canvas.width = 64; canvas.height = 64; canvas.getContext('2d').drawImage(image, 0, 0, 64, 64); data = canvas.toDataURL('image/png'); } catch {}
    if (avatarCache.size > 300) avatarCache.clear();
    avatarCache.set(src, data);
  }
  return avatarCache.get(src);
}
// The main process says how hard to poll: 'active' (window focused), 'idle'
// (visible but unfocused) or 'hidden' (tray or minimized), where main sends
// telegram:poll itself because a hidden page's timers are throttled.
let pollTier = 'active';
const pollDelay = { active: 2500, idle: 5000 };
function schedulePoll() {
  clearTimeout(timer);
  clearInterval(heartbeat);
  heartbeat = undefined;
  if (pollTier === 'hidden') return;
  timer = setTimeout(async () => { await sync(); schedulePoll(); }, pollDelay[pollTier]);
  heartbeat = setInterval(publishActivityAvailability, 2500);
}
window.addEventListener('DOMContentLoaded', () => {
  const style = document.createElement('style'); style.textContent = CSS; document.head.appendChild(style);
  sync(); schedulePoll();
});
ipcRenderer.on('workspace:poll-tier', (_event, tier) => { pollTier = tier in pollDelay || tier === 'hidden' ? tier : 'active'; schedulePoll(); if (pollTier !== 'hidden') sync(); });
ipcRenderer.on('telegram:poll', sync);
ipcRenderer.send('workspace:poll-tier-pull');
ipcRenderer.on('workspace:bot-activity', (_event, working) => { workActivity = working && typeof working === 'object' ? working : {}; renderAgentBubble(); });
ipcRenderer.send('workspace:bot-activity-pull');
window.addEventListener('hashchange', renderAgentBubble);
window.addEventListener('offline', publishActivityAvailability);
window.addEventListener('online', publishActivityAvailability);
window.addEventListener('beforeunload', () => { sendActivity('unavailable'); clearTimeout(timer); clearInterval(heartbeat); db?.close(); });
