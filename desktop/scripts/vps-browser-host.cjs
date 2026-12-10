#!/usr/bin/env node
// Add-on browser host. Stock Hermes connects through MCP; its runtime is unchanged.
const { authorizeBot, privateJson, registryFile: botRegistryFile } = require('../src/bot-auth.cjs');
const { calls, context, remainingMs, checkCall } = require('../src/call-budget.cjs');
const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os'),
  http = require('node:http'),
  crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { CDP, AGENT_BROWSER_FLAGS, screenshotClip } = require('../src/cdp.cjs');
const { pageReadFailure, normalizeUrl, agentPageUrl, redactTabForBot, cdpMethodError, normalizeHost, requireActor, requireAgentRead, requireAgentClaim, reviewedHandoff, isAuthorized, hostShouldReload, errorMessage, TAB_UNRESPONSIVE_MESSAGE, requireResponsiveTab, clearUnresponsiveTab, evaluateForTab, handbackRequest, liveHandback, nextHandback, dialogAnswer, answerDialog, challengeReply, captchaHandback, captchaWatchStep, cdpChallengeSafe, viewerUrl } = require('../src/core.cjs');
const agentInputModule = require('../src/agent-input.cjs');
const { isReadOnlyScript } = require('../src/commit-patterns.cjs');
const batchFlow = require('../src/batch-flow.cjs');
const { createAgentInput, APPROVED, refuseChallenge, tintScript, botAccent } = agentInputModule;
// Nobody watches the VM pointer live, so agent-input skips its glide pacing (isVisible) when it supports that.
const INPUT_ACTIONS = agentInputModule.INPUT_ACTIONS || new Set(['click', 'type', 'press', 'move', 'scroll']);
const { listReadExpression, cachedSnapshot, settleSnapshot, readEffect, passCloudflare, challengeProbeExpression, checkpointExpression, restoreExpression, followUpInstallExpression, lastReadOf } = require('../src/browser-page.cjs');
const root =
  process.env.HERMES_VPS_BROWSER_DATA ||
  (process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support', 'hermes-alans-way', 'browser')
    : path.join(os.homedir(), '.local', 'share', 'hermes-alans-way', 'browser'));
const configFile = path.join(root, 'config.json'),
  connectionFile = path.join(root, 'connection.json'),
  registryFile = path.join(root, 'tabs.json'),
  mirrorFile = path.join(root, 'mirror.json');
// Both broker tokens belong to the broker OS user. Export only identity-bound
// bot connections with bot-credential.cjs to separate bot OS users.
// The app token authorizes human-only operations. It lives outside the agent's
// connection file; config.appTokenFile can move it somewhere the agent user
// cannot read (see the setup notes for running the broker under another user).
function appTokenFile() {
  let configured;
  try { configured = JSON.parse(fs.readFileSync(configFile)).appTokenFile; } catch { /* default location */ }
  return typeof configured === 'string' && path.isAbsolute(configured) ? configured : path.join(root, 'app-token.json');
}
function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file + '.tmp', JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const EMPTY_EFFECT = { navigated: false, changed: false, text: '' };
const intParam = (url, key, min, max) => {
  const raw = url.searchParams.get(key);
  if (raw === null) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value)) throw fail(`${key} must be an integer.`);
  return Math.max(min, Math.min(max, value));
};
// Must stay below the request timeouts for /actions in request() and the
// Mac's SSH proxy, allowing a final 30s wait step to finish.
const BATCH_BUDGET_MS = 50000;
const FLOW = Symbol('batch-flow');
const MIRROR_TTL_MS = 24 * 3600000;
const RESTORE_PARALLEL = 4, RESTORE_LOAD_ATTEMPTS = 50;
// Every request an agent-held tab (or a frame, worker or pop-up of it) makes is
// paused and checked against the barrier in core.cjs before it leaves, so
// redirects, userinfo URLs, pop-ups and subresources cannot reach loopback or
// metadata. Human tabs are not intercepted. Known gaps: WebSocket handshakes
// (the Fetch domain never sees them), service workers and shared workers (not
// tied to one tab), and hostnames that merely resolve to a blocked address.
const FETCH_ALL = [{ urlPattern: '*' }];
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
// Judged on the host alone: userinfo on a public host is no threat, and on a
// blocked host it must not be a way round the check.
const agentUrlProblem = (url) => {
  let u;
  try { u = new URL(String(url)); } catch { return ''; }
  if (!/^https?:$/.test(u.protocol)) return '';
  try { agentPageUrl(`http://${u.host}/`); return ''; } catch (e) { return e.message; }
};
// The release the checkout was installed from; vm-update.sh verifies the
// broker reports this after a tag switch, so it must come from package.json,
// never a literal.
let hostVersion = '';
try { hostVersion = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version || ''; } catch {}
const overseerBots = new Set(
  String(process.env.HERMES_OVERSEER_BOT_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id && id.length <= 100),
);
async function read(req, limit = 150000) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw fail('Request too large.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString() || '{}');
}
async function request(input) {
  const c = privateJson(connectionFile);
  if (!/^\/v1\/(status|tabs|mirror|restore|computer)(\/|$)/.test(input.path)) throw new Error('Invalid browser operation.');
  if (c.botId && (c.botId !== input.botId || input.human || input.path.startsWith('/v1/mirror'))) throw new Error('Bot credentials cannot request another identity or human operations.');
  const token = input.human || input.path.startsWith('/v1/mirror') ? privateJson(appTokenFile()).token : c.token;
  const response = await fetch(c.url + input.path, {
    method: input.method || 'GET',
    headers: {
      Authorization: 'Bearer ' + token,
      'X-Hermes-Bot': String(input.botId || ''),
      'X-Hermes-Bot-Name': encodeURIComponent(String(input.botName || '').slice(0, 80)),
      'X-Hermes-Human': input.human ? '1' : '0',
      'X-Control-Epoch': String(input.epoch || ''),
      'Content-Type': 'application/json',
    },
    ...(input.body ? { body: JSON.stringify(input.body) } : {}),
    signal: AbortSignal.timeout(/\/actions$/.test(input.path) ? 84000 : 25000),
  });
  const data = await response.json();
  return { status: response.status, data };
}
async function serve() {
  const cfg = JSON.parse(fs.readFileSync(configFile));
  let cdp;
  try {
    cdp = await CDP.connect(cfg.cdpUrl);
  } catch (error) {
    if (!cfg.browserCommand) throw error;
    const child = spawn(cfg.browserCommand, [...(cfg.browserArgs || []), ...AGENT_BROWSER_FLAGS], {
      detached: true,
      stdio: 'ignore',
      env: process.env,
    });
    child.unref();
    for (let n = 0; n < 40; n++) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        cdp = await CDP.connect(cfg.cdpUrl);
        break;
      } catch {}
    }
    if (!cdp) throw new Error('Configured VPS Chromium did not become available.');
  }
  const tabs = new Map();
  // The noVNC page a person opens to solve a challenge on this desktop, when
  // setup recorded one. Never with a password or token in it.
  const viewer = viewerUrl(cfg.viewerUrl || process.env.ALANS_WAY_VIEWER_URL);
  // The Mac shell forwards each bot's display name so the in-page agent cursor
  // shows it instead of a generic "Agent" inside the streamed desktop.
  const botNames = new Map();
  process.env.ALANS_WAY_AGENT_DESKTOP = '1';
  const desktop = require(process.platform === 'darwin' ? '../src/computer.cjs' : '../src/vps-computer.cjs');
  const computerRoutes = require('../src/computer-http.cjs').createComputerRoutes({
    host: 'vps',
    hostComputer: desktop.service, desktopLease: require('../src/computer-helper.cjs').createDesktopLease(),
    nameForBot: id => botNames.get(id) || id, readJson: read, intParam,
  });
  let persistQueue = Promise.resolve();
  const describe = (t) => ({
    id: t.id,
    targetId: t.targetId,
    title: t.title,
    url: t.url,
    botId: t.botId,
    allowedBots: t.allowedBots ?? [],
    favicon: t.favicon || '',
    agentHue: botAccent(t.botId).hue,
    controller: t.controller,
    epoch: t.epoch,
    host: 'vps',
    session: 'shared-vps',
    loading: false,
    viewport: t.viewport || null,
    agentCursor: t.agentCursor || null,
    agentBusy: input.isDispatching(t),
    handoff: t.handoff || null,
    handback: liveHandback(t) || null,
    blocked: t.blocked || null,
  });
  function persist() {
    // hostOpened, humanHeld and lastUsedAt are the reaper's bookkeeping; they
    // ride along in the registry so a restart keeps a tab's real age.
    const data = [...tabs.values()].map((t) => ({
      ...describe(t),
      hostOpened: t.hostOpened === true,
      humanHeld: t.humanHeld === true,
      humanLock: t.humanLock === true,
      lastUsedAt: t.lastUsedAt || 0,
    }));
    persistQueue = persistQueue.then(() => write(registryFile, data));
    return persistQueue;
  }
  const input = createAgentInput({
    requireActor: (tab, botId, epoch, mutate) =>
      requireActor(tab, botId, epoch, mutate, overseerBots.has(botId)),
    command: (tab, method, params) => tab.view.webContents.command(method, params),
    botName: (id) => botNames.get(id) || 'Agent',
    isVisible: () => false,
  });
  // Every CDP session that carries a tab's traffic (its own, plus auto-attached
  // frames, workers and pop-ups) maps to the tab whose controller decides.
  const sessionOwner = new Map();
  // Agent tabs get the request filter on every session; giving a tab back
  // turns it off again so human browsing pays nothing.
  function syncFetch(tab) {
    const on = tab.controller === 'agent';
    return Promise.all([...tab.sessions].map((sid) => guardSession(sid, on).catch(() => {})));
  }
  const guardSession = (sid, on) =>
    cdp.send(on ? 'Fetch.enable' : 'Fetch.disable', on ? { patterns: FETCH_ALL } : {}, sid);
  // The settle tracker is seeded on every agent session's new documents, so a
  // page that bound fetch or setTimeout at module init still routes through
  // the tracker once an action arms it. Inert until armed; a tab going back
  // to a human sheds the seed again.
  const trackSeeds = new Map();
  const followUpSource = followUpInstallExpression();
  const seedSession = async (sid, on) => {
    if (on && !trackSeeds.has(sid)) {
      const added = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: followUpSource }, sid).catch(() => null);
      trackSeeds.set(sid, (added && added.identifier) || true);
    } else if (!on && trackSeeds.has(sid)) {
      const id = trackSeeds.get(sid);
      trackSeeds.delete(sid);
      await cdp.send(typeof id === 'string' ? 'Page.removeScriptToEvaluateOnNewDocument' : 'Page.removeAllScriptsToEvaluateOnNewDocument',
        typeof id === 'string' ? { identifier: id } : {}, sid).catch(() => {});
    }
  };
  function syncTrack(tab) {
    return Promise.all([...tab.sessions].map((sid) => seedSession(sid, tab.controller === 'agent')));
  }
  async function attach(data) {
    const wc = await cdp.page(data.targetId);
    const t = { ...data, agentSince: data.agentSince ?? (data.controller === 'agent' ? Date.now() : undefined), view: { webContents: wc }, refs: new Set(), generation: 0, queue: Promise.resolve(), sessions: new Set([wc.sessionId]), lastUsedAt: Number(data.lastUsedAt) || Date.now() };
    const execute = wc.executeJavaScript;
    // CDP has no unresponsive-page event. A Runtime.evaluate that exceeds the
    // browser command bound is the cheap signal available here; the timed-out
    // script may still run later, so the tab is not trusted again.
    wc.executeJavaScript = (expression) => evaluateForTab(t, execute, expression);
    const navigationListener = (m) => {
      if (tabs.get(t.id) !== t) { cdp.listeners.delete(navigationListener); return; }
      if (m.sessionId === wc.sessionId && m.method === 'Page.frameNavigated' && m.params?.frame && !m.params.frame.parentId) clearUnresponsiveTab(t);
    };
    cdp.listeners.add(navigationListener);
    tabs.set(t.id, t);
    sessionOwner.set(wc.sessionId, { tab: t, targetId: data.targetId });
    // Dialog and navigation events need Page enabled, including on a tab
    // reattached after a broker restart.
    wc.command('Page.enable').catch(() => {});
    // A pop-up's early session was filed under its opener; it belongs to this tab now.
    for (const [sid, entry] of sessionOwner) if (entry.targetId === data.targetId && entry.tab !== t) { entry.tab = t; t.sessions.add(sid); }
    await wc.command('Target.setAutoAttach', AUTO_ATTACH).catch(() => {});
    await syncFetch(t);
    await syncTrack(t);
    return t;
  }
  const newTarget = async () =>
    (await cdp.send('Target.createTarget', { url: 'about:blank', newWindow: true, background: true })).targetId;
  const closeTarget = (targetId) => cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  const targets = (await cdp.send('Target.getTargets')).targetInfos;
  let registry = [];
  try {
    registry = JSON.parse(fs.readFileSync(registryFile));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  // A restart keeps who holds each tab (the epoch still moves on, so stale
  // refs are refused). Targets lost to a Chromium crash or VM reboot reopen
  // at their saved URL rather than vanishing from the task.
  for (const saved of registry) {
    const controller = saved.controller === 'agent' ? 'agent' : 'human';
    const carried = { ...saved, controller, epoch: (saved.epoch || 0) + 1, ...(controller === 'agent' ? { agentSince: Date.now() } : {}) };
    try {
      const target = targets.find((t) => t.targetId === saved.targetId && t.type === 'page');
      let tab;
      if (target) tab = await attach({ ...carried, url: target.url, title: target.title });
      else {
        tab = await attach({ ...carried, targetId: await newTarget() });
        if (/^https?:\/\//i.test(saved.url)) {
          await tab.view.webContents.command('Page.enable');
          await tab.view.webContents.command('Page.navigate', { url: saved.url });
        }
      }
      if (controller === 'agent') tab.view.webContents.executeJavaScript(tintScript(true)).catch(() => {});
    } catch (e) {
      process.stderr.write(`Could not reattach saved tab ${String(saved.id).slice(0, 40)}: ${e.message}\n`);
      tabs.delete(saved.id);
    }
  }
  await persist();
  const agentIdleMs = Math.max(1, Number(process.env.HERMES_AGENT_IDLE_MINUTES) || 15) * 60000;
  // Agent runs leave their tabs behind forever, and each costs the VM a
  // renderer process. A bot's next open retires its agent tabs idle past
  // ALANS_WAY_VM_TAB_IDLE_MINUTES and any beyond ALANS_WAY_VM_MAX_TABS,
  // least recently used first. Tabs a human holds, a tab mid-action, the
  // freshest tab and tabs the host never opened (pop-ups, VNC pages) are
  // never reaped.
  const maxBotTabs = Math.max(1, Number(process.env.ALANS_WAY_VM_MAX_TABS) || 6);
  const tabIdleMs = Math.max(0, Number(process.env.ALANS_WAY_VM_TAB_IDLE_MINUTES) || 30) * 60000;
  setInterval(() => {
    const now = Date.now();
    for (const t of tabs.values()) {
      if (t.controller !== 'agent' || t.pendingActions > 0 || input.isDispatching(t)) continue;
      if (now - Math.max(t.agentSince || 0, t.lastAgentActivity || 0) <= agentIdleMs) continue;
      t.controller = 'human';
      // The idle clock's release stays retakeable; only an explicit takeover
      // seals a tab to bots.
      t.humanLock = false;
      t.epoch++;
      t.refs.clear();
      syncFetch(t);
      syncTrack(t);
      input.clear(t).catch(() => {});
      t.view.webContents.executeJavaScript(tintScript(false)).catch(() => {});
      persist();
    }
  }, 30000).unref();
  cdp.socket.addEventListener('close', () => {
    process.stderr.write('Chromium disconnected; restarting the broker through its service.\n');
    process.exit(1);
  });
  async function setController(tab, controller, human, handback) {
    const wasAgent = tab.controller === 'agent';
    tab.handback = handback;
    tab.controller = controller === 'agent' ? 'agent' : 'human';
    // Only a person holding the tab protects it from reaping; a bot's own
    // release does not.
    tab.humanHeld = tab.controller === 'human' && (human === true || (!wasAgent && tab.humanHeld === true));
    // An explicit human takeover seals the tab to bots until the human
    // hands it back (the seal persists across restarts); a bot's own
    // release or the idle clock stays retakeable, and a lock stays locked.
    if (tab.controller === 'agent') { tab.humanLock = false; tab.agentSince = Date.now(); }
    else if (wasAgent) tab.humanLock = human === true;
    // A tab handed back ends the challenge encounter it was handed over for.
    if (tab.controller === 'agent' && tab.challengeLog) tab.challengeLog.on = '';
    tab.epoch++;
    tab.refs.clear();
    await syncFetch(tab);
    await syncTrack(tab);
    await input.clear(tab);
    await tab.view.webContents.executeJavaScript(tintScript(tab.controller === 'agent')).catch(() => {});
    await persist();
  }
  // A blocking challenge holds the tab for the person until the watch sees
  // it clear, the person gives it back, or the 30-minute hold lapses.
  async function handleChallenge(tab, url, raw) {
    const challenge = challengeReply(tab, url, raw);
    if (challenge?.blocking && tab.controller === 'agent')
      await setController(tab, 'human', false, { ...captchaHandback(url, challenge), state: 'awaiting_human', botId: tab.botId, since: Date.now(), ...(viewer ? { viewerUrl: viewer } : {}) });
    return challenge ? { challenge } : {};
  }
  setInterval(() => {
    for (const tab of tabs.values()) {
      const h = liveHandback(tab);
      if (tab.controller !== 'human' || h?.reason !== 'captcha' || h.state === 'human_returned') { tab.captchaWatch = undefined; continue; }
      if (tab.captchaProbing) continue;
      tab.captchaProbing = true;
      Promise.race([tab.view.webContents.executeJavaScript(challengeProbeExpression()), new Promise((r) => setTimeout(r, 2000, null))]).catch(() => null).then(async (probe) => {
        tab.captchaProbing = false;
        if (!tabs.has(tab.id) || liveHandback(tab) !== h) return;
        tab.captchaWatch = captchaWatchStep(tab.captchaWatch || { seen: h.auto === true, clear: 0, typing: '' }, probe);
        if (!tab.captchaWatch.resume) return;
        tab.captchaWatch = undefined;
        await setController(tab, 'agent', true, { ...h, state: 'human_returned', returnedAt: Date.now(), resumed: 'auto' });
      }).catch(() => {});
    }
  }, 1000).unref();
  async function open(body, botId, human, prepare, reap = true) {
    if (body.host !== undefined && normalizeHost(body.host) !== 'vm')
      throw fail('This connection serves only the VPS browser. Use the Mac connector for Mac tasks.', 503);
    if (!botId || botId.length > 100) throw fail('X-Hermes-Bot is required.');
    if (tabs.size >= 40) throw fail('Close a VPS browser tab before opening another.');
    const url = human ? normalizeUrl(body.url) : agentPageUrl(body.url);
    const targetId = await newTarget();
    let tab;
    try {
      tab = await attach({
        id: crypto.randomUUID(),
        targetId,
        title: 'New VPS tab',
        url: 'about:blank',
        botId,
        allowedBots: [],
        controller: human ? 'human' : 'agent',
        epoch: 1,
        agentSince: human ? undefined : Date.now(),
        hostOpened: true,
        humanHeld: human === true,
        // A tab is not idle while it is still opening, and its idle clock
        // starts when the open finishes rather than when it was requested.
        opening: true,
      });
      await persist();
      await tab.view.webContents.command('Page.enable');
      if (prepare) await prepare(tab);
      await tab.view.webContents.command('Page.navigate', { url });
    } catch (e) {
      if (tab) tabs.delete(tab.id);
      await closeTarget(targetId);
      await persist().catch(() => {});
      throw fail('VPS tab could not be opened and was closed. Retry the open.', 502);
    }
    try {
      // A laptop-close continue must not wait out a slow Docs or Notion load.
      // The tab id is returned immediately; the next snapshot sees loading.
      if (body.settle === false) {
        tab.url = url;
        if (tab.controller === 'agent') tab.view.webContents.executeJavaScript(tintScript(true)).catch(() => {});
      } else {
        await loaded(tab, url);
        if (tab.controller === 'agent') await tab.view.webContents.executeJavaScript(tintScript(true)).catch(() => {});
      }
      tab.opening = false;
      tab.lastUsedAt = Date.now();
      await persist();
    } catch (e) {
      if (tab) tab.opening = false;
      throw fail('VPS tab opened but navigation needs review. List its state before retrying.', 502);
    }
    // A mirror restore opens its own fan-out; capping mid-flight would close
    // tabs the same restore is still opening, so only direct opens reap.
    return { tab, closed: reap ? await reapAgentTabs(botId, tab) : [] };
  }
  // Closes the bot's stale and over-cap agent tabs. "Used" is any open,
  // snapshot or action on the tab; human-held, busy and not-host-opened tabs
  // are skipped, and the most recently used one always survives.
  async function reapAgentTabs(botId, keep) {
    const now = Date.now();
    // A tab waiting on the person (a CAPTCHA they may be solving) is theirs too.
    const held = [...tabs.values()].filter((t) => t.botId === botId && t.hostOpened === true && t.humanHeld !== true && liveHandback(t)?.state !== 'awaiting_human');
    const newest = held.reduce((a, t) => (!a || (t.lastUsedAt || 0) > (a.lastUsedAt || 0) ? t : a), null);
    const closable = held.filter((t) => t !== keep && t !== newest && t.opening !== true && !(t.pendingActions > 0) && !input.isDispatching(t));
    const doomed = new Set(closable.filter((t) => now - (t.lastUsedAt || 0) > tabIdleMs));
    const lru = closable.filter((t) => !doomed.has(t)).sort((a, b) => (a.lastUsedAt || 0) - (b.lastUsedAt || 0));
    while (held.length - doomed.size > maxBotTabs && lru.length) doomed.add(lru.shift());
    const closed = [];
    for (const t of doomed) {
      closed.push({ tabId: t.id, url: t.url });
      t.epoch++;
      await input.clear(t).catch(() => {});
      await closeTarget(t.targetId);
      tabs.delete(t.id);
    }
    if (closed.length) await persist().catch(() => {});
    return closed;
  }
  // Readable (parsed) is enough to act; a restore waits for complete so
  // deferred scripts have booted before its drafts and scroll land.
  async function loaded(tab, url, attempts = 80, previous, full = false) {
    for (let i = 0; i < attempts; i++) {
      const s = await tab.view.webContents
        .executeJavaScript('({url:location.href,title:document.title,ready:document.readyState})')
        .catch(() => null);
      if ((s && s.url !== 'about:blank' && s.url !== previous && (full ? s.ready === 'complete' : s.ready !== 'loading')) || (s && url === 'about:blank')) {
        tab.url = s.url;
        tab.title = s.title;
        tab.favicon = await tab.view.webContents
          .executeJavaScript("document.querySelector('link[rel~=icon]')?.href || ''")
          .catch(() => '');
        return;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw fail('VPS page is still loading. Inspect it before continuing.', 504);
  }
  // Reload and history entries resolve on dispatch, not on load. Subscribe
  // before triggering so a cached or same-document navigation is not missed.
  async function settle(tab, trigger) {
    const wc = tab.view.webContents;
    await wc.command('Page.enable').catch(() => {});
    let listener, timer, crossDoc = false;
    const settled = new Promise((resolve) => {
      listener = (m) => {
        if (m.sessionId !== wc.sessionId) return;
        // A main-frame frameNavigated means the document was swapped; a
        // same-document step (pushState, hash) only fires navigatedWithinDocument.
        if (m.method === 'Page.frameNavigated' && m.params?.frame && !m.params.frame.parentId) crossDoc = true;
        if (m.method === 'Page.loadEventFired' || m.method === 'Page.navigatedWithinDocument' ||
          (m.method === 'Page.frameNavigated' && m.params?.type === 'BackForwardCacheRestore')) resolve();
      };
      cdp.listeners.add(listener);
      timer = setTimeout(resolve, 15000);
    });
    try {
      await trigger();
      await settled;
    } finally {
      clearTimeout(timer);
      cdp.listeners.delete(listener);
    }
    const s = await wc.executeJavaScript('({url:location.href,title:document.title})').catch(() => null);
    if (s) Object.assign(tab, s);
    return crossDoc;
  }
  async function history(tab, action) {
    const wc = tab.view.webContents;
    if (action === 'reload') return settle(tab, () => wc.command('Page.reload'));
    const h = await wc.command('Page.getNavigationHistory');
    const e = h.entries[h.currentIndex + (action === 'back' ? -1 : 1)];
    if (!e) throw fail(action === 'back' ? "Cannot go back: no earlier page in this tab's history." : "Cannot go forward: no later page in this tab's history.");
    return settle(tab, () => wc.command('Page.navigateToHistoryEntry', { entryId: e.id }));
  }
  async function actionEffect(tab, opts) {
    try {
      requireAgentRead(tab);
      const effect = await readEffect((code) => { requireAgentRead(tab); return tab.view.webContents.executeJavaScript(code); }, tab, opts);
      requireAgentRead(tab);
      if (effect) return { ...effect, ...(await handleChallenge(tab, effect.effect?.url || tab.url, effect.challenge)), ...takePageEvents(tab) };
      return { effect: { ...EMPTY_EFFECT }, error: 'The page returned no state.', ...takePageEvents(tab) };
    } catch (error) {
      if (error && error.status === 409) throw error;
      return { effect: { ...EMPTY_EFFECT }, error: String(error && error.message || error), ...takePageEvents(tab) };
    }
  }
  function takePageEvents(tab) {
    const dialogs = tab.dialogs;
    tab.dialogs = undefined;
    const opened = tab.opened;
    tab.opened = undefined;
    return { ...(dialogs ? { dialogs } : {}), ...(opened ? { opened: opened.filter((item) => tabs.has(item.tabId)).map((item) => ({ ...item, url: tabs.get(item.tabId).url || item.url, title: tabs.get(item.tabId).title || '', epoch: tabs.get(item.tabId).epoch })) } : {}) };
  }
  // dialog on an action (or a batch step) answers the confirm or prompt that
  // action raises; without it they are dismissed.
  async function vpsPerform(tab, body, botId, overseer, depth = 0) {
    if (body.dialog === undefined) return vpsStep(tab, body, botId, overseer, depth);
    const before = tab.dialogAnswer;
    tab.dialogAnswer = dialogAnswer(body.dialog);
    try { return await vpsStep(tab, body, botId, overseer, depth); } finally { tab.dialogAnswer = before; }
  }
  async function vpsStep(tab, body, botId, overseer, depth) {
    const wc = tab.view.webContents;
    requireActor(tab, botId, body.epoch, true, overseer);
    requireResponsiveTab(tab);
    if (depth === 0 && body.action === 'batch') {
      const steps = Array.isArray(body.steps) ? body.steps : [];
      if (steps.length > 25) throw fail('A batch can hold at most 25 steps; split it.');
      if (!steps.length) throw fail('batch needs a non-empty steps array (max 25).');
      try { batchFlow.validateBatch(steps, { approved: body.approval !== undefined }); } catch (error) { throw fail(error.message); }
    }
    if (depth === 0) input.approve(tab, body);
    const finish = async (payload, opts) => depth > 0 ? { ...payload, ...(opts?.clicked ? { clicked: opts.clicked } : {}) } : { ...payload, ...(await actionEffect(tab, { ...opts, held: body.generation })) };
    const probe = (cond) => wc.executeJavaScript(batchFlow.conditionExpression(cond, tab.refSeed)).catch(() => false);
    if (batchFlow.FLOW_ACTIONS.has(body.action)) {
      if (depth === 0 || !body[FLOW]) throw fail('if and repeat run inside a batch.');
      // Inner steps get the epoch only: an approval belongs to one top-level step, so they face the commit gate on their own.
      return batchFlow.run(body, { ctx: body[FLOW], test: probe, before: checkCall, aborted: () => false, leaf: async (step) => {
        try { return await vpsPerform(tab, { ...step, epoch: body.epoch }, botId, overseer, 1); }
        catch (error) { throw batchFlow.flowApprovalError(error); }
      } });
    }
    if (body.action === 'batch') {
      if (depth > 0) throw fail('Batches cannot nest.');
      const steps = Array.isArray(body.steps) ? body.steps : [];
      if (steps.length > 25) throw fail('A batch can hold at most 25 steps; split it.');
      if (!steps.length) throw fail('batch needs a non-empty steps array (max 25).');
      try { batchFlow.validateBatch(steps); } catch (error) { throw fail(error.message); }
      const results = [], started = Date.now(), flow = batchFlow.context(BATCH_BUDGET_MS);
      let lastTarget, lastClicked, sawInput = false;
      for (const step of steps) {
        if (!step || typeof step !== 'object') { results.push({ ok: false, error: 'Invalid step.' }); break; }
        if (Date.now() - started > BATCH_BUDGET_MS) { results.push({ ok: false, error: `batch stopped after ${BATCH_BUDGET_MS / 1000}s; remaining steps were not run. Snapshot, then continue.` }); break; }
        try { checkCall(); }
        catch (error) { results.push({ ok: false, code: error.code, error: error.message }); break; }
        try {
          const { clicked, ...result } = await vpsPerform(tab, { ...step, epoch: body.epoch, [APPROVED]: body[APPROVED], [FLOW]: flow }, botId, overseer, 1);
          results.push({ ok: true, ...result });
          if (clicked) lastClicked = clicked;
        }
        catch (error) { results.push({ ok: false, error: errorMessage(error), ...(error.flowResults ? { results: error.flowResults } : {}) }); if (batchFlow.hasInput(step, INPUT_ACTIONS)) sawInput = true; break; }
        // A step aimed by name reports the ref it resolved to.
        const ref = results.at(-1).ref || step.ref;
        if (ref !== undefined || step.selector !== undefined) lastTarget = { ref, selector: step.selector };
        if ((INPUT_ACTIONS.has(step.action) && step.action !== 'move') || batchFlow.hasInput(step, INPUT_ACTIONS)) sawInput = true;
      }
      // A takeover mid-batch seals the accumulated step results too.
      requireActor(tab, botId, body.epoch, true, overseer);
      return { results, ...(await actionEffect(tab, { target: lastTarget, clicked: lastClicked, settle: sawInput, held: body.generation })), dispatched: true };
    }
    // Page script and DevTools calls are checked in their branches, after the challenge preflight.
    if (body.action !== 'cdp' && body.action !== 'eval') await input.guard(tab, body);
    if (body.action === 'read') {
      const maxChars = Number.isInteger(body.maxChars) ? Math.min(Math.max(body.maxChars, 0), 20000) : 600;
      requireAgentRead(tab);
      if (body.list !== undefined) {
        const code = listReadExpression(body);
        const data = await wc.executeJavaScript(code).catch(error => { error.status ||= 400; throw error; });
        requireActor(tab, botId, body.epoch, true, overseer);
        return finish({ ...data, dispatched: true });
      }
      // A read step is the model's own baseline, so it must not plant the doc
      // marker: on a fresh document the missing marker is what lets the final
      // effect report the navigation it observed.
      let data;
      try { data = await cachedSnapshot(code => { requireActor(tab, botId, body.epoch, true, overseer); return wc.executeJavaScript(code); }, { maxChars, maxElements: 0, elementMs: 5, mark: false }); }
      catch (error) { if (error?.status === 409) throw error; throw pageReadFailure(); }
      requireActor(tab, botId, body.epoch, true, overseer);
      if (!data || typeof data.text !== 'string') throw pageReadFailure();
      tab.lastRead = data.sameDoc === false ? null : lastReadOf(data); tab.docMarked = tab.docMarked || data.sameDoc === true;
      return finish({ text: data.text, dispatched: true });
    }
    if (body.action === 'eval') {
      const code = String(body.code || '');
      if (!code || code.length > 16384) throw fail('eval needs a code string (max 16KB).');
      // A script that can write can reach a widget anywhere on the page, so it
      // faces the probe no matter how slowly it answers. A provably read-only
      // one cannot answer a challenge at all: it is still refused when the page
      // is known to show one, but a probe that cannot answer in time must not
      // refuse it either — reads never face this guard.
      if (isReadOnlyScript(code)) {
        try { await refuseChallenge(wc); } catch (error) { if (error?.code === 'challenge_present') throw error; }
      } else await refuseChallenge(wc);
      await input.guard(tab, body);
      let value = await Promise.race([
        wc.executeJavaScript(code),
        new Promise((_, reject) => setTimeout(() => reject(fail('eval timed out after 15s. ' + TAB_UNRESPONSIVE_MESSAGE, 408)), 15000)),
      ]);
      // A takeover while the eval ran seals the result.
      requireActor(tab, botId, body.epoch, true, overseer);
      const serialized = typeof value === 'string' ? value : JSON.stringify(value);
      if (serialized && serialized.length > 48000) value = serialized.slice(0, 48000) + '…[truncated]';
      return finish({ value, dispatched: true });
    }
    if (body.action === 'wait' && body.name !== undefined) {
      const timeoutMs = Math.min(Math.max(Number(body.timeout) || 10000, 100), depth > 0 ? remainingMs(30000) : 30000);
      const cond = { name: body.name, role: body.role, row: body.row, selector: body.selector, text: body.text, url: body.url, visible: body.visible, gone: body.gone };
      try { return finish({ ...(await batchFlow.waitFor(cond, { test: probe, timeoutMs })), dispatched: true }); } catch (error) { if (!error.status) throw error; throw fail(error.message, error.status); }
    }
    if (body.action === 'wait') {
      const selector = String(body.selector || '').slice(0, 2000);
      const text = String(body.text || '').slice(0, 2000);
      const urlPart = String(body.url || '').slice(0, 2000);
      const visible = body.visible === true;
      const gone = body.gone === true;
      const timeout = Math.min(Math.max(Number(body.timeout) || 10000, 100), depth > 0 ? remainingMs(30000) : 30000);
      if (!selector && !text && !urlPart) throw fail('wait needs a selector, text, or url to wait for.');
      const waitCode = (ms) => `new Promise((resolve) => {
        const sel = ${JSON.stringify(selector)}, txt = ${JSON.stringify(text)}, urlP = ${JSON.stringify(urlPart)}, vis = ${visible}, gone = ${gone};
        const deadline = Date.now() + ${ms};
        const check = () => {
          if (urlP && !location.href.includes(urlP)) return false;
          if (sel) {
            const el = document.querySelector(sel);
            if (!el) return false;
            if (vis) {
              const r = el.getBoundingClientRect();
              if (!r.width || !r.height) return false;
              if (el.checkVisibility && !el.checkVisibility({ checkVisibilityCSS: true })) return false;
            }
          }
          if (txt && !(document.body && document.body.innerText.includes(txt))) return false;
          return true;
        };
        const met = () => check() !== gone;
        const t0 = Date.now();
        let mo, poll;
        const done = (found) => { clearInterval(poll); if (mo) mo.disconnect(); resolve({ found, waited: Date.now() - t0 }); };
        if (met()) return done(true);
        mo = new MutationObserver(() => { if (met()) done(true); });
        mo.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
        poll = setInterval(() => { if (met() || Date.now() > deadline) done(met()); }, 100);
        setTimeout(() => done(met()), ${ms});
      })`;
      const hostStart = Date.now();
      let value = null;
      while (Date.now() - hostStart < timeout + 1000) {
        const remaining = Math.max(400, timeout - (Date.now() - hostStart));
        const attempt = await Promise.race([
          wc.executeJavaScript(waitCode(remaining)).catch(() => ({ navRetry: true })),
          new Promise((r) => setTimeout(() => r({ navRetry: true }), remaining + 1500)),
        ]);
        if (attempt && !attempt.navRetry) { value = attempt; break; }
        if (urlPart && tab.url.includes(urlPart) !== gone) { value = { found: true, waited: Date.now() - hostStart }; break; }
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!value || !value.found) throw fail(`wait timed out after ${value ? value.waited : Date.now() - hostStart}ms for ${gone ? 'absence of ' : ''}${[selector && `selector ${JSON.stringify(selector)}`, text && `text ${JSON.stringify(text.slice(0, 80))}`, urlPart && `url containing ${JSON.stringify(urlPart.slice(0, 80))}`].filter(Boolean).join(' and ')}. Snapshot the page to see its current state.`, 408);
      // A successful wait observed the page, so it becomes the read baseline:
      // the final effect must not re-report what the wait already confirmed.
      const waited = await cachedSnapshot(code => { requireActor(tab, botId, body.epoch, true, overseer); return wc.executeJavaScript(code); }, { maxChars: 8000, maxElements: 0, elementMs: 5, mark: false }).catch(() => null);
      if (waited) { tab.lastRead = waited.sameDoc === false ? null : lastReadOf(waited); tab.docMarked = tab.docMarked || waited.sameDoc === true; }
      return finish({ waited: value.waited, dispatched: true });
    }
    if (body.action === 'viewport') {
      if (body.clear === true) {
        await wc.command('Emulation.clearDeviceMetricsOverride');
        delete tab.viewport;
        return finish({ viewport: null, dispatched: true });
      }
      const width = Math.round(Number(body.width)), height = Math.round(Number(body.height));
      const scale = Math.min(Math.max(Number(body.scale) || 1, 0.1), 5);
      if (!Number.isInteger(width) || !Number.isInteger(height) || width < 100 || width > 7680 || height < 100 || height > 4320)
        throw fail('viewport needs width 100-7680 and height 100-4320, or clear:true.');
      await wc.command('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false });
      tab.viewport = { width, height, scale };
      return finish({ viewport: tab.viewport, dispatched: true });
    }
    if (body.action === 'cdp') {
      const method = String(body.method || '');
      const methodError = cdpMethodError(method);
      if (methodError) throw fail(methodError);
      const params = { ...(body.params && typeof body.params === 'object' ? body.params : {}) };
      if (JSON.stringify(params).length > 64000) throw fail('cdp params too large (max 64KB).');
      if (method === 'Page.navigate') {
        if (typeof params.url !== 'string' || !params.url) throw fail('Page.navigate needs a url string.');
        params.url = agentPageUrl(params.url);
      }
      // While a challenge is on the page, only read-only methods run: raw input,
      // script and DOM writes could all reach the widget.
      if (!cdpChallengeSafe(method, params)) await refuseChallenge(wc);
      // A challenge answers first: input or script aimed at a CAPTCHA goes to the person, not to approval.
      await input.guard(tab, { ...body, params });
      let value = await Promise.race([
        wc.command(method, params),
        new Promise((_, reject) => setTimeout(() => reject(fail('cdp timed out after 20s.', 408)), 20000)),
      ]);
      const serialized = typeof value === 'string' ? value : JSON.stringify(value);
      if (serialized && serialized.length > 48000) value = serialized.slice(0, 48000) + '…[truncated]';
      return finish({ value, dispatched: true });
    }
    let result = {}, didNavigate, clicked;
    if (INPUT_ACTIONS.has(body.action)) {
      const { input: _input, cursor, navigated, clicked: control, ...performed } = await input.perform(tab, body, botId);
      result = { ...performed, ...(depth === 0 && cursor ? { cursor: { x: cursor.x, y: cursor.y } } : {}) };
      didNavigate = navigated;
      clicked = control;
    } else if (body.action === 'navigate') {
      await input.clear(tab);
      requireActor(tab, botId, body.epoch, true, overseer);
      const target = agentPageUrl(body.url);
      await wc.command('Page.navigate', { url: target });
      await loaded(tab, target);
      didNavigate = true;
    } else if (['back', 'forward', 'reload'].includes(body.action)) {
      await input.clear(tab);
      requireActor(tab, botId, body.epoch, true, overseer);
      didNavigate = await history(tab, body.action);
    } else throw fail('Unsupported VPS action.');
    // Navigations retire every ref; input keeps them, and the page's ref
    // store answers for any control the input removed.
    if (!INPUT_ACTIONS.has(body.action)) tab.refs.clear();
    result.dispatched = true;
    // A move changes no page state; report it without paying for a read.
    if (body.action === 'move') return depth > 0 ? result : { ...result, effect: { ...EMPTY_EFFECT } };
    return finish(result,
      { navigated: didNavigate, clicked, settle: INPUT_ACTIONS.has(body.action), target: result.ref || body.ref !== undefined || body.selector !== undefined ? { ref: result.ref || body.ref, selector: body.selector } : undefined });
  }
  const mirror = (() => { try { return JSON.parse(fs.readFileSync(mirrorFile)).bots || {}; } catch { return {}; } })();
  const saveMirror = () => write(mirrorFile, { bots: mirror });
  const mirrorFresh = (entry) => entry && Number(entry.refreshedAt ?? entry.updatedAt) > Date.now() - MIRROR_TTL_MS;
  // A mirror the app stopped refreshing (app closed, bot removed) must not
  // resurrect an old task on a failover days later.
  for (const bot of Object.keys(mirror)) {
    if (!mirrorFresh(mirror[bot]) || !Array.isArray(mirror[bot].tabs)) delete mirror[bot];
    else for (const key of ['restored', 'restoredAt', 'verification', 'restoredUrl']) mirror[bot][key] ||= {};
  }
  saveMirror();
  const finite = (v, max) => (Number.isFinite(Number(v)) ? Math.max(0, Math.min(max, Number(v))) : 0);
  const SECRET_FIELD = /password|passwd|secret|token|otp|one.time|credit|card|cc-|cvc|cvv/i;
  function cleanMirrorTab(t) {
    if (!t || !/^[\w-]{1,100}$/.test(String(t.id)) || typeof t.url !== 'string' || t.url.length > 2000 || !/^https?:\/\//i.test(t.url)) return null;
    const drafts = (Array.isArray(t.drafts) ? t.drafts : [])
      .filter((d) => d && typeof d.selector === 'string' && d.selector.length < 500 && typeof d.value === 'string' && d.value.length <= 10000 && d.type !== 'password' && !SECRET_FIELD.test(d.selector))
      .slice(0, 30)
      .map((d) => ({ selector: d.selector, tag: String(d.tag || ''), type: String(d.type || ''), editable: d.editable === true, value: d.value }));
    return { id: String(t.id), url: t.url, title: String(t.title || '').slice(0, 300), scroll: { x: finite(t.scroll?.x, 1e7), y: finite(t.scroll?.y, 1e7) }, drafts, cookies: cleanCookies(t.cookies) };
  }
  function cleanCookies(list) {
    return (Array.isArray(list) ? list : [])
      .filter((c) => c && typeof c.name === 'string' && typeof c.value === 'string' && c.name.length <= 4096 && c.value.length <= 8192 && /^\.?[\w.-]{1,253}$/.test(String(c.domain)) && typeof c.path === 'string' && c.path.startsWith('/'))
      .slice(0, 150)
      .map((c) => ({
        name: c.name, value: c.value, domain: c.domain, path: c.path,
        expires: c.session === true || !(Number(c.expires) > 0) ? -1 : Number(c.expires),
        httpOnly: c.httpOnly === true, secure: c.secure === true, session: c.session === true || !(Number(c.expires) > 0),
        ...(['Strict', 'Lax', 'None'].includes(c.sameSite) ? { sameSite: c.sameSite } : {}),
      }));
  }
  function saveMirrorEntry(body) {
    if (typeof body.bot !== 'string' || !body.bot || body.bot.length > 100) throw fail('mirror needs a bot id.');
    if (!Array.isArray(body.tabs)) throw fail('mirror needs a tabs array.');
    const previous = mirror[body.bot];
    const cleaned = body.tabs.slice(0, 40).map(cleanMirrorTab).filter(Boolean);
    const entry = {
      updatedAt: previous && JSON.stringify(previous.tabs) === JSON.stringify(cleaned) ? previous.updatedAt : Math.max(Date.now(), (previous?.updatedAt || 0) + 1),
      refreshedAt: Date.now(),
      tabs: cleaned,
      restored: previous?.restored || {}, restoredAt: previous?.restoredAt || {}, verification: previous?.verification || {}, restoredUrl: previous?.restoredUrl || {},
    };
    mirror[body.bot] = entry;
    saveMirror();
    return { stored: entry.tabs.length, updatedAt: entry.updatedAt };
  }
  const cookieParams = (t) => t.cookies.filter((c) => c.session || c.expires > Date.now() / 1000).map(({ session, expires, domain, ...c }) => ({
    ...c,
    ...(session ? {} : { expires }),
    ...(domain.startsWith('.') ? { domain } : { url: `${c.secure ? 'https' : 'http'}://${domain}${c.path}` }),
  }));
  // One bad cookie rejects a whole Network.setCookies call; retry singly so
  // the rest of the site's session still lands.
  async function setCookies(tab, cookies) {
    if (!cookies.length) return;
    const wc = tab.view.webContents;
    try { await wc.command('Network.setCookies', { cookies }); } catch {
      for (const cookie of cookies) await wc.command('Network.setCookie', cookie).catch(() => {});
    }
  }
  // Brings one mirrored tab to the VM: a new tab, or the one an earlier restore
  // opened when the mirror has moved on since. The load wait is short (a slow
  // page is reported review_required rather than holding up the failover).
  async function restoreTab(bot, entry, t) {
    const at = entry.updatedAt;
    let url;
    try { url = agentPageUrl(t.url); } catch { return null; }
    let tab = tabs.get(entry.restored[t.id]);
    if (tab && (entry.restoredAt[t.id] || 0) >= at) return { tab, verification: entry.verification[t.id] || 'review_required' };
    // A tab the human holds is theirs: never navigated, never claimed. One the
    // agent has moved on with (or is acting in) keeps its work.
    if (tab && tab.controller === 'human') return { tab, verification: 'human_has_control' };
    if (tab && (tab.url !== entry.restoredUrl[t.id] || tab.pendingActions > 0 || input.isDispatching(tab)))
      return { tab, verification: entry.verification[t.id] || 'review_required' };
    const cookies = cookieParams(t);
    let previous;
    if (tab) {
      previous = tab.url === url ? undefined : tab.url;
      await setCookies(tab, cookies);
      tab.controller = 'agent';
      tab.humanHeld = false;
      tab.humanLock = false;
      tab.agentSince = Date.now();
      tab.lastUsedAt = Date.now();
      tab.epoch++;
      tab.refs.clear();
      await syncFetch(tab);
      await syncTrack(tab);
      await input.clear(tab);
      await tab.view.webContents.command('Page.navigate', { url });
      tab.view.webContents.executeJavaScript(tintScript(true)).catch(() => {});
    } else tab = (await open({ url, settle: false }, bot, false, (opened) => setCookies(opened, cookies), false)).tab;
    const ready = await loaded(tab, url, RESTORE_LOAD_ATTEMPTS, previous, true).then(() => true, () => false);
    const result = ready ? await tab.view.webContents.executeJavaScript(restoreExpression({ url: t.url, scroll: t.scroll, drafts: t.drafts })).catch(() => null) : null;
    const verification = result?.verification || 'review_required';
    const live = mirror[bot];
    if (live) { live.restored[t.id] = tab.id; live.restoredAt[t.id] = at; live.verification[t.id] = verification; live.restoredUrl[t.id] = tab.url; }
    return { tab, verification };
  }
  // Restores are serialized per host (a retry after a timeout returns the tabs
  // already opened) and run RESTORE_PARALLEL tabs at a time inside one call.
  let restoreQueue = Promise.resolve();
  function restoreMirror(bot) {
    const run = restoreQueue.then(async () => {
      const entry = mirror[bot], map = {}, verification = {};
      if (!mirrorFresh(entry)) return { map, verification };
      const results = new Array(entry.tabs.length);
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(RESTORE_PARALLEL, entry.tabs.length) }, async () => {
        while (next < entry.tabs.length) {
          const index = next++;
          try { results[index] = await restoreTab(bot, entry, entry.tabs[index]); } catch (e) {
            process.stderr.write(`Mirror restore skipped ${entry.tabs[index].id}: ${e.message}\n`);
          }
        }
      }));
      entry.tabs.forEach((t, index) => {
        if (!results[index]) return;
        map[t.id] = results[index].tab.id;
        verification[t.id] = results[index].verification;
      });
      saveMirror();
      return { map, verification };
    });
    restoreQueue = run.catch(() => {});
    return run;
  }
  // A tab an agent holds never rests on a blocked address, whichever way it
  // got there (redirect, window.open, eval). The tab says why.
  function sendBack(tab, url, problem) {
    tab.blocked = { url: String(url).slice(0, 500), reason: problem, at: Date.now() };
    tab.refs.clear();
    tab.view.webContents.command('Page.navigate', { url: 'about:blank' }).catch(() => {});
    persist().catch(() => {});
  }
  cdp.listeners.add((event) => {
    // An open dialog blocks every evaluate and input on its page, so an agent
    // tab answers it at once (answerDialog) and the next action reply says
    // what it said. A human's tab keeps its dialog for the human.
    if (event.method === 'Page.javascriptDialogOpening') {
      const tab = sessionOwner.get(event.sessionId)?.tab;
      if (tab?.controller === 'agent') {
        const { record, params } = answerDialog(event.params.type, event.params.message, tab.dialogAnswer);
        tab.dialogs = [...(tab.dialogs || []), record].slice(-20);
        cdp.send('Page.handleJavaScriptDialog', params, event.sessionId).catch(() => {});
      }
    }
    if (event.method === 'Fetch.requestPaused') {
      const owner = sessionOwner.get(event.sessionId)?.tab;
      const problem = owner?.controller === 'agent' ? agentUrlProblem(event.params.request?.url) : '';
      if (problem && owner.blocked?.url !== event.params.request.url) {
        owner.blocked = { url: String(event.params.request.url).slice(0, 500), reason: problem, at: Date.now() };
        persist().catch(() => {});
      }
      cdp.send(problem ? 'Fetch.failRequest' : 'Fetch.continueRequest',
        problem ? { requestId: event.params.requestId, errorReason: 'BlockedByClient' } : { requestId: event.params.requestId },
        event.sessionId).catch(() => {});
    }
    // New pages, frames and workers start paused. The filter goes on before
    // they run, and they are always released, even when guarding fails.
    if (event.method === 'Target.attachedToTarget') {
      const { sessionId, targetInfo, waitingForDebugger } = event.params;
      (async () => {
        try {
          const own = [...tabs.values()].some((t) => t.targetId === targetInfo.targetId);
          const owner = event.sessionId ? sessionOwner.get(event.sessionId)?.tab
            : own ? null : [...sessionOwner.values()].find((e) => e.targetId === targetInfo.openerId)?.tab;
          if (owner) {
            sessionOwner.set(sessionId, { tab: owner, targetId: targetInfo.targetId });
            owner.sessions.add(sessionId);
            if (owner.controller === 'agent' && /^(page|iframe)$/.test(targetInfo.type)) {
              await guardSession(sessionId, true);
              await seedSession(sessionId, true);
            }
            if (/^(page|iframe|worker)$/.test(targetInfo.type)) await cdp.send('Target.setAutoAttach', AUTO_ATTACH, sessionId).catch(() => {});
          }
        } catch (e) {
          process.stderr.write(`Could not guard ${targetInfo.type} target: ${e.message}\n`);
        } finally {
          if (waitingForDebugger) cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
        }
      })();
    }
    if (event.method === 'Target.detachedFromTarget') {
      const entry = sessionOwner.get(event.params.sessionId);
      if (entry) { entry.tab.sessions.delete(event.params.sessionId); sessionOwner.delete(event.params.sessionId); }
      trackSeeds.delete(event.params.sessionId);
    }
    if (event.method === 'Target.targetInfoChanged') {
      const info = event.params.targetInfo;
      const tab = [...tabs.values()].find((t) => t.targetId === info.targetId);
      if (tab) {
        const moved = info.url !== tab.url;
        tab.url = info.url;
        tab.title = info.title;
        const problem = tab.controller === 'agent' ? agentUrlProblem(info.url) : '';
        if (problem && moved) sendBack(tab, info.url, problem);
        else if (moved && tab.controller === 'agent') {
          if (tab.blocked && info.url !== 'about:blank' && !info.url.startsWith('chrome-error:')) tab.blocked = null;
          tab.view.webContents.executeJavaScript(tintScript(true)).catch(() => {});
        }
        persist().catch(() => {});
      }
    }
    if (event.method === 'Target.targetDestroyed') {
      const tab = [...tabs.values()].find((t) => t.targetId === event.params.targetId);
      if (tab) {
        tabs.delete(tab.id);
        persist().catch(() => {});
      }
    }
    if (event.method === 'Target.targetCreated') {
      const info = event.params.targetInfo;
      const parent = [...tabs.values()].find((t) => t.targetId === info.openerId);
      if (info.type === 'page' && parent && ![...tabs.values()].some((t) => t.targetId === info.targetId)) {
        const problem = parent.controller === 'agent' ? agentUrlProblem(info.url) : '';
        if (problem) {
          parent.blocked = { url: String(info.url).slice(0, 500), reason: problem, at: Date.now() };
          closeTarget(info.targetId);
          persist().catch(() => {});
        } else
          attach({
            id: crypto.randomUUID(),
            targetId: info.targetId,
            title: info.title,
            url: info.url,
            botId: parent.botId,
            allowedBots: [],
            controller: parent.controller,
            epoch: 1,
          })
            .then(async (t) => {
              // Let the popup load without cancelling the opener's in-flight click.
              if (parent.focusEmulation) {
                await parent.view.webContents.command('Emulation.setFocusEmulationEnabled', { enabled: false });
                parent.focusEmulation = false;
              }
              // The next reply to the bot that opened it names it.
              if (parent.controller === 'agent') parent.opened = [...(parent.opened || []), { tabId: t.id, url: info.url }].slice(-10);
              return persist();
            })
            .catch(() => {});
      }
    }
  });
  await cdp.send('Target.setDiscoverTargets', { discover: true });
  await cdp.send('Target.setAutoAttach', AUTO_ATTACH);
  const token = crypto.randomBytes(32).toString('hex');
  const appToken = crypto.randomBytes(32).toString('hex');
  write(appTokenFile(), { token: appToken });
  let inFlight = 0;
  const server = http.createServer(async (req, res) => {
    inFlight++;
    res.on('close', () => { inFlight = Math.max(0, inFlight - 1); });
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    const isApp = isAuthorized(req.headers.authorization, appToken);
    if (req.headers.origin || !(isApp || isAuthorized(req.headers.authorization, token) || authorizeBot(botRegistryFile(root), req.headers.authorization, String(req.headers['x-hermes-bot'] || ''))))
      return send(401, { error: 'Unauthorized' });
    const url = new URL(req.url, 'http://127.0.0.1');
    // Status must answer even while Chromium is down: it is the liveness,
    // version and busy readout the updater and the router both depend on.
    if (url.pathname === '/v1/status')
      return send(200, {
        name: 'Hermes VPS browser',
        version: hostVersion,
        host: 'vps',
        platform: process.platform,
        protocol: 1,
        session: 'shared-vps',
        capabilities: ['computer', 'computer-v2', ...(process.platform === 'darwin' ? ['computer-window-v1', 'computer-launch-v1', 'computer-open-v1'] : []), 'tabs', 'snapshot', 'screenshot', 'background-input', 'control-epochs', 'checkpoint', 'agent-desktop', 'name-targets', 'batch-flow', 'commit-check', ...(agentInputModule.APPROVAL_BINDING_VERSION === 1 ? ['approval-binding-v1'] : [])],
        tabCount: tabs.size,
        browserUp: cdp.socket.readyState === 1,
        busy: [...tabs.values()].some((t) => (t.pendingActions || 0) > 0 || input.isDispatching(t)),
      });
    try {
      const botId = String(req.headers['x-hermes-bot'] || ''),
        human = req.headers['x-hermes-human'] === '1',
        overseer = overseerBots.has(botId);
      if (human && !isApp) throw fail('Human-only operations need the app token.', 403);
      const describeForCaller = (tab) => human ? describe(tab) : redactTabForBot(describe(tab));
      try {
        const botName = decodeURIComponent(String(req.headers['x-hermes-bot-name'] || '')).slice(0, 80);
        if (botId && botName) botNames.set(botId, botName);
      } catch {}
      if (await computerRoutes(req, res, url, botId, send)) return;
      if (cdp.socket.readyState !== 1) return send(503, { error: 'VPS Chromium disconnected. Inspect task state before retrying.' });
      if (url.pathname === '/v1/tabs' && req.method === 'GET')
        return send(200, {
          tabs: [...tabs.values()]
            .filter((t) => human || overseer || t.botId === botId || (t.allowedBots ?? []).includes(botId))
            .map(describeForCaller),
        });
      if (url.pathname === '/v1/tabs' && req.method === 'POST') {
        // A cookie jar can outgrow the default body cap.
        const body = await read(req, human ? 2000000 : undefined);
        // A Move from the app carries the page's sign-in cookies; they land
        // before the first load. Agents cannot plant cookies this way.
        const cookies = human ? cookieParams({ cookies: cleanCookies(body.cookies) }) : [];
        const { tab: opened, closed } = await open(body, botId, human, cookies.length ? (t) => setCookies(t, cookies) : undefined);
        return send(201, { ...describeForCaller(opened), ...(cookies.length ? { signIns: cookies.length } : {}), ...(closed.length ? { closedTabs: closed } : {}) });
      }
      // Which Mac tabs still in the mirror a restore resumed on a live VM tab,
      // so the app can retire its own copies when it wakes. No freshness test:
      // a push that lands after the restore (in flight at sleep) is still stale.
      if (url.pathname === '/v1/mirror/continued' && req.method === 'GET') {
        if (!isApp) throw fail('Only the app may read the mirror.', 403);
        const bots = {};
        for (const [bot, entry] of Object.entries(mirror)) for (const t of entry.tabs || []) {
          const vmId = entry.restored?.[t.id];
          if (vmId && tabs.has(vmId)) (bots[bot] ||= {})[t.id] = vmId;
        }
        return send(200, { bots });
      }
      if (url.pathname === '/v1/mirror' && req.method === 'POST') {
        if (!isApp) throw fail('Only the app may update the mirror.', 403);
        return send(200, saveMirrorEntry(await read(req, 4000000)));
      }
      if (url.pathname === '/v1/restore' && req.method === 'POST') {
        const body = await read(req);
        if (typeof body.bot !== 'string' || !body.bot || body.bot.length > 100) throw fail('restore needs a bot id.');
        if (!isApp && !overseer && body.bot !== botId) throw fail('This mirror belongs to a different bot.', 403);
        return send(200, await restoreMirror(body.bot));
      }
      const m =
          /^\/v1\/tabs\/([\w-]+)(?:\/(snapshot|screenshot|actions|human-actions|control|activate|checkpoint|restore|grant))?$/.exec(
            url.pathname,
          ),
        tab = m && tabs.get(m[1]);
      if (!tab) throw fail('VPS tab not found.', 404);
      if (!human) requireActor(tab, botId, undefined, false, overseer);
      let control;
      if (req.method === 'POST' && m[2] === 'control') {
        control = await read(req);
        if (!control || !['human', 'agent'].includes(control.controller)) throw fail('controller must be human or agent.');
      }
      // The app touching a human-controlled tab on a person's behalf counts as
      // a human holding it, so the reaper leaves it alone; a tab released by
      // a bot or the idle clock stays reapable.
      if (human && tab.controller === 'human') tab.humanHeld = true;
      const wc = tab.view.webContents;
      if (req.method === 'GET' && !m[2]) return send(200, describeForCaller(tab));
      if (!human) tab.lastAgentActivity = Date.now();
      if (req.method === 'GET' && m[2] === 'snapshot') {
        if (!human) requireAgentRead(tab);
        tab.lastUsedAt = Date.now();
        const opts = {
          maxChars: intParam(url, 'maxChars', 0, 20000),
          maxElements: intParam(url, 'maxElements', 0, 300),
          since: intParam(url, 'since', 0, Number.MAX_SAFE_INTEGER),
        };
        const work = tab.queue.then(async () => {
          if (!human) requireAgentRead(tab);
          requireResponsiveTab(tab);
          const generation = ++tab.generation;
          let timer;
          const read = () => Promise.race([
            cachedSnapshot(code => { if (!human) requireAgentRead(tab); return wc.executeJavaScript(code); }, { ...opts, seed: tab.refSeed }),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(fail('Snapshot timed out after 10s. ' + TAB_UNRESPONSIVE_MESSAGE, 503)), 10000);
            }),
          ]).finally(() => clearTimeout(timer));
          let data = await read();
          // A Cloudflare check that clears by itself is waited out here too.
          if (!human && data?.challenge?.kind === 'cloudflare' && await passCloudflare((code) => wc.executeJavaScript(code))) data = await read();
          if (!data || !Array.isArray(data.elements)) throw fail('Snapshot returned no page data.', 503);
          if (!human) requireAgentRead(tab);
          tab.url = data.url;
          tab.title = data.title;
          const settled = settleSnapshot(tab, data, generation, opts.since);
          return { ...settled, ...(human ? {} : await handleChallenge(tab, data.url, settled.challenge)), tab: describeForCaller(tab) };
        });
        tab.queue = work.catch(() => {});
        return send(200, await work);
      }
      if (req.method === 'GET' && m[2] === 'screenshot') {
        if (!human) requireAgentRead(tab);
        const format = url.searchParams.get('format') ?? 'jpeg';
        if (!['jpeg', 'png', 'webp'].includes(format)) throw fail('format must be jpeg, png, or webp.');
        const quality = intParam(url, 'quality', 1, 100) ?? 50;
        const maxWidth = intParam(url, 'maxWidth', 1, 10000) ?? 960;
        const rawCrop = url.searchParams.get('crop');
        const capture = tab.queue.then(async () => {
          if (!human) requireAgentRead(tab);
          await wc.executeJavaScript('new Promise(resolve => { const timer = setTimeout(resolve, 250); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(); })); })');
          const viewport = await wc.executeJavaScript(
            '({width:globalThis.visualViewport?.width ?? innerWidth,height:globalThis.visualViewport?.height ?? innerHeight,pageLeft:globalThis.visualViewport?.pageLeft ?? scrollX,pageTop:globalThis.visualViewport?.pageTop ?? scrollY,deviceScaleFactor:devicePixelRatio})',
          );
          // No resize post-capture here: clip.scale is the downscale knob,
          // keeping the emitted image at maxWidth pixels when it would exceed it.
          const { clip, crop } = screenshotClip(viewport, rawCrop, maxWidth);
          const params = { format, fromSurface: true, clip };
          if (format !== 'png') params.quality = quality;
          const shot = await wc.command('Page.captureScreenshot', params);
          if (!human) requireAgentRead(tab);
          return { shot, viewport, crop };
        });
        tab.queue = capture.catch(() => {});
        const { shot, viewport, crop } = await capture;
        return send(200, { base64: shot.data, mimeType: { jpeg: 'image/jpeg', webp: 'image/webp', png: 'image/png' }[format], viewport, ...(rawCrop === null ? {} : { crop }), tab: describeForCaller(tab) });
      }
      if (req.method === 'POST' && m[2] === 'actions') {
        const controller = new AbortController();
        res.on('close', () => { if (!res.writableFinished) controller.abort(); });
        const call = context(req.headers['x-alans-way-remaining-ms'] === undefined ? undefined : Number(req.headers['x-alans-way-remaining-ms']), controller.signal);
        const body = await read(req);
        tab.lastUsedAt = Date.now();
        tab.pendingActions = (tab.pendingActions || 0) + 1;
        let closed = false;
        res.on('close', () => { if (!res.writableFinished) closed = true; });
        const action = tab.queue.then(async () => {
          if (closed) throw fail('The request was closed before this action started.', 499);
          const result = await calls.run(call, () => vpsPerform(tab, body, botId, overseer));
          // The bot is acting on the tab again; human_returned has done its job.
          if (tab.handback?.state === 'human_returned') tab.handback = null;
          await persist();
          return { ...result, tab: describeForCaller(tab) };
        }).finally(() => {
          tab.pendingActions--;
          if (!human) tab.lastAgentActivity = Date.now();
        });
        tab.queue = action.catch(() => {});
        return send(200, await action);
      }
      if ((human || overseer || botId === tab.botId) && req.method === 'POST' && m[2] === 'control') {
        const body = control;
        if (human && body.giveBack === true && (body.controller !== 'agent' || tab.controller !== 'human' || liveHandback(tab)?.state !== 'awaiting_human' || body.epoch !== tab.epoch)) return send(200, { ...describe(tab), ...(body.epoch !== tab.epoch && tab.controller === 'human' && liveHandback(tab)?.state === 'awaiting_human' ? { refused: 'stale' } : {}) });
        if (!human && body.controller === 'agent') { requireAgentClaim(tab); tab.handoff = reviewedHandoff(tab.handoff); }
        const handback = !human && body.controller !== 'agent' ? handbackRequest(body) : null;
        if (human && body.handoff?.phase === 'handed_off')
          tab.handoff = {
            id: String(body.handoff.id || '').slice(0, 100),
            phase: 'handed_off',
            sourceHost: 'vps',
            destinationHost: body.handoff.destinationHost === 'mac' ? 'mac' : 'vps',
            destinationTabId: String(body.handoff.destinationTabId || '').slice(0, 100),
            createdAt: Number(body.handoff.createdAt) || Date.now(),
          };
        else if (human && body.controller === 'agent') tab.handoff = reviewedHandoff(tab.handoff);
        const next = nextHandback(tab, body.controller, human ? 'human' : 'agent', handback);
        if (next?.reason === 'captcha' && viewer) next.viewerUrl = viewer;
        await setController(tab, body.controller, human, next);
        return send(200, describeForCaller(tab));
      }
      if (human && req.method === 'POST' && m[2] === 'activate') {
        await cdp.send('Target.activateTarget', { targetId: tab.targetId });
        return send(200, describe(tab));
      }
      if (human && req.method === 'POST' && m[2] === 'human-actions') {
        if (tab.controller !== 'human') throw fail('Take control before navigating.', 409);
        const body = await read(req),
          epoch = tab.epoch;
        const operation = tab.queue.then(async () => {
          if (tab.controller !== 'human' || tab.epoch !== epoch) throw fail('Control changed. Inspect the tab.', 409);
          if (body.action === 'navigate') {
            const target = normalizeUrl(body.url);
            await wc.command('Page.navigate', { url: target });
            await loaded(tab, target);
          } else if (['back', 'forward', 'reload'].includes(body.action)) await history(tab, body.action);
          else throw fail('Unsupported human browser navigation.');
          tab.refs.clear();
          await persist();
          return { tab: describe(tab) };
        });
        tab.queue = operation.catch(() => {});
        return send(200, await operation);
      }
      if (human && req.method === 'POST' && m[2] === 'grant') {
        const body = await read(req);
        if (typeof body.botId === 'string' && body.botId.length && body.botId.length <= 100) tab.botId = body.botId;
        tab.allowedBots = [
          ...new Set(
            (body.botIds || []).filter(
              (id) => typeof id === 'string' && id.length && id.length <= 100 && id !== tab.botId,
            ),
          ),
        ];
        tab.epoch++;
        tab.refs.clear();
        await input.clear(tab);
        await persist();
        return send(200, describe(tab));
      }
      if (human && req.method === 'POST' && m[2] === 'checkpoint') {
        if (tab.controller !== 'human') throw fail('Take control before checkpointing.', 409);
        const body = await read(req);
        await tab.queue;
        const page = await wc.executeJavaScript(checkpointExpression(body.includeDrafts));
        // Move back: the page's own cookies, for the app to set before it loads the page locally.
        if (body.includeCookies === true && /^https?:\/\//.test(page.url)) page.cookies = ((await wc.command('Network.getCookies', { urls: [page.url] }).catch(() => null))?.cookies || []).slice(0, 150);
        return send(200, page);
      }
      if (human && req.method === 'POST' && m[2] === 'restore') {
        if (tab.controller !== 'human') throw fail('Destination must remain under human review.', 409);
        const body = await read(req);
        await tab.queue;
        const result = await wc.executeJavaScript(restoreExpression(body.checkpoint));
        tab.handoff = {
          ...body.handoff,
          destinationTabId: tab.id,
          verification: result.verification,
          restoredDrafts: result.restored,
          skippedDrafts: result.skipped,
        };
        await persist();
        return send(200, { ...result, tab: describe(tab) });
      }
      if (req.method === 'DELETE' && !m[2]) {
        if (!human) requireActor(tab, botId, Number(req.headers['x-control-epoch']), true, overseer);
        tab.epoch++;
        await input.clear(tab);
        await cdp.send('Target.closeTarget', { targetId: tab.targetId });
        tabs.delete(tab.id);
        await persist();
        return send(200, { closed: true });
      }
      throw fail('Unsupported VPS operation.', 405);
    } catch (e) {
      send((e && e.status) || 400, { error: errorMessage(e), ...(e && e.code ? { code: e.code } : {}) });
    }
  });
  const port = cfg.port || 9465;
  // 78 (EX_CONFIG) lets the service unit stop restarting a broker that can
  // never bind, via RestartPreventExitStatus=78.
  server.on('error', (e) => {
    process.stderr.write(e.code === 'EADDRINUSE'
      ? `VPS browser host cannot listen on 127.0.0.1:${port}: port already in use. Stop the other broker or set a different "port" in config.json.\n`
      : `VPS browser host cannot listen: ${e.message}\n`);
    process.exit(e.code === 'EADDRINUSE' ? 78 : 1);
  });
  server.listen(port, '127.0.0.1', () => {
    write(connectionFile, { url: 'http://127.0.0.1:' + server.address().port, token, protocol: 1, host: 'vps' });
    process.stderr.write('VPS browser host ready on loopback.\n');
  });
  let startedMtime = 0;
  try { startedMtime = fs.statSync(__filename).mtimeMs; } catch { /* a missing script has nothing newer to load */ }
  const reloadTimer = setInterval(() => {
    let mtime = startedMtime;
    try { mtime = fs.statSync(__filename).mtimeMs; } catch { return; }
    if (!hostShouldReload(mtime, startedMtime, inFlight)) return;
    process.stderr.write('vps-browser-host: script replaced; exiting so the service loads it\n');
    process.exit(1);
  }, 5000);
  reloadTimer.unref();
}
if (require.main === module) {
  const mode = process.argv[2];
  if (mode === 'serve')
    serve().catch((e) => {
      process.stderr.write(e.message + '\n');
      process.exit(1);
    });
  else if (mode === 'request') {
    let bytes = 0,
      text = '';
    process.stdin.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > 4100000) process.exit(1);
      text += chunk;
    });
    // ASCII only: a PowerShell default shell on a Windows VM re-encodes anything else.
    process.stdin.on('end', () =>
      Promise.resolve()
        .then(() => JSON.parse(text))
        .then(request)
        .then((data) => process.stdout.write(JSON.stringify(data).replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))))
        .catch(() => {
          process.stdout.write(
            JSON.stringify({
              status: 503,
              data: { error: 'VPS browser host unavailable. Check its service and Chromium.' },
            }),
          );
        }),
    );
  } else {
    process.stderr.write(
      'Usage: vps-browser-host.cjs serve | request\nConfiguration lives in HERMES_VPS_BROWSER_DATA/config.json or the default private browser data directory.\n',
    );
    process.exit(1);
  }
}
