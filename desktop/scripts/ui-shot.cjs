// Screenshots of the real app for agents that cannot look at a screen: runs it hidden (see src/hidden-mode.cjs) with a
// throwaway profile and fake data only, drives it to a few named states and writes one PNG per state.
//   npm run ui:shot -- --out <dir> [--state <one of the STATES below>]
const fs = require('node:fs');
const path = require('node:path');

const WIDTH = 1440, HEIGHT = 900;
const UNIFIED_STATES = ['unified', 'unified-picker', 'unified-busy'];
const SETTINGS_STATES = ['settings-bots', 'settings-browser', 'settings-recordings', 'settings-computer', 'settings-connections', 'settings-updates', 'settings-about'];
const STATES = ['home', 'narrow', 'chat', 'compact', 'onboarding', 'connect-server', 'connect-error', 'settings', ...SETTINGS_STATES, 'newtab', ...UNIFIED_STATES];
const KEY = 'mock-key-0000000000000001';

if (!process.versions.electron) {
  const http = require('node:http');
  const { spawn } = require('node:child_process');
  const { createMock } = require('../test/native-chat-mock.cjs');
  const { privateTmp } = require('../test/with-tmp.cjs');
  const { hiddenEnv, watchdog } = require('../test/hidden-env.cjs');
  const { seedUnifiedShotMock } = require('../test/unified-fixture.cjs');
  const arg = name => { const at = process.argv.indexOf(`--${name}`); return at < 0 ? '' : process.argv[at + 1] || ''; };
  const out = path.resolve(arg('out') || '');
  const only = arg('state');
  if (!arg('out') || (only && !STATES.includes(only))) { console.error(`Usage: npm run ui:shot -- --out <dir> [--state ${STATES.join('|')}]`); process.exit(2); }
  fs.mkdirSync(out, { recursive: true });
  (async () => {
    const tmp = privateTmp({ strict: false });
    const profile = fs.mkdtempSync(path.join(tmp.dir, 'ui-shot-'));
    const wantsUnified = !only || UNIFIED_STATES.includes(only);
    const mock = await createMock({ key: KEY, streamPaceMs: wantsUnified ? 180 : 0 }).listen();
    if (wantsUnified) {
      seedUnifiedShotMock(mock);
      mock.botChatStream = 'stream-long-cancelled.sse';
    }
    // Stands in for Hermes Desktop at a bot's address; one bot points at a port nothing listens on.
    const webapp = http.createServer((req, res) => {
      if (req.url === '/api/status') { res.setHeader('Content-Type', 'application/json'); return res.end('{"version":"0.23.0"}'); }
      res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>Hermes Desktop</title><main>Hermes Desktop</main>');
    });
    await new Promise(resolve => webapp.listen(0, '127.0.0.1', resolve));
    const { env, binary } = hiddenEnv({ ...process.env, ...tmp.env });
    Object.assign(env, { HERMES_TEST_PROFILE: profile, SHOT_OUT: out, SHOT_STATE: only, NATIVE_CHAT_URL: mock.url, WEBAPP_URL: `http://127.0.0.1:${webapp.address().port}/` });
    const child = spawn(binary, [`--user-data-dir=${profile}`, __filename], { env, stdio: 'inherit' });
    const deadline = setTimeout(() => { console.error('ui:shot exceeded 120s.'); child.kill('SIGKILL'); }, 120000);
    let aborted = false;
    const stop = watchdog(child, reason => { aborted = true; console.error(`WATCHDOG ABORT: ${reason}`); });
    child.once('close', code => {
      clearTimeout(deadline); stop(); mock.close(); webapp.closeAllConnections(); webapp.close();
      const clean = tmp.finish();
      process.exit(aborted ? 99 : code || (clean ? 0 : 1));
    });
  })();
} else {
  const assert = require('node:assert/strict');
  const { app, BrowserWindow, session } = require('electron');
  const { prepareFixture, quitFixture } = require('../test/electron-fixture.cjs');
  if (!require('../src/hidden-mode.cjs').isHidden()) { console.error('ui:shot only runs in the hidden mode.'); app.exit(2); }
  const profile = process.env.HERMES_TEST_PROFILE, out = process.env.SHOT_OUT, only = process.env.SHOT_STATE;
  prepareFixture(profile);
  // Fixed fake bots: Alan is open, Scout has unread messages, Quill's Hermes Desktop is unreachable, Relay is working, Nova waits for you.
  const bots = [
    { id: '1001', isBot: true, name: 'Alan', username: 'alan_bot', preview: 'Booked the 3pm.' },
    { id: '1002', isBot: true, name: 'Scout Research Assistant', username: 'scout_bot', unread: 3, preview: 'Three sources agree.' },
    { id: '1003', isBot: true, name: 'Quill', username: 'quill_bot', preview: 'Draft is ready.' },
    { id: '1004', isBot: true, name: 'Relay', username: 'relay_bot', preview: 'Checking the inbox.' },
    { id: '1005', isBot: true, name: 'Nova', username: 'nova_bot', preview: 'Needs your approval.' },
  ];
  fs.writeFileSync(path.join(profile, 'preferences.json'), JSON.stringify({ onboarded: true, preview: false, hermesWebappUrl: process.env.WEBAPP_URL,
    bots, selectedBotId: '1001', order: bots.map(bot => bot.id) }));
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const until = async (read, why, ms = 20000) => {
    for (const end = Date.now() + ms; ; await sleep(25)) { const value = await read(); if (value) return value; if (Date.now() > end) throw new Error(`Timed out: ${why}`); }
  };
  // Nothing leaves the machine: pages load from files and the loopback fixtures only.
  app.whenReady().then(() => session.defaultSession.webRequest.onBeforeRequest((details, callback) =>
    callback({ cancel: !/^(file|devtools|data|blob):|^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(details.url) })));
  require('../src/main.cjs');

  (async () => {
    const win = await until(() => BrowserWindow.getAllWindows()[0], 'workspace window');
    const shell = win.webContents;
    await until(() => !shell.isLoading() && shell.getURL().endsWith('index.html'), 'workspace page');
    const run = expression => shell.executeJavaScript(expression);
    win.setContentSize(WIDTH, HEIGHT);

    // What the fake bots are doing cannot come from a live Telegram, so the state the window receives is decorated.
    const overlay = state => {
      const inbox = JSON.parse(JSON.stringify(state.inbox || {}));
      if (inbox['1005']?.rows?.native) inbox['1005'].rows.native.waiting = true;
      for (const [id, row] of Object.entries(inbox)) row.surface = id === '1003' ? 'hermes-desktop' : 'native';
      return { ...state, inbox, webappStatus: 'unreachable',
        bots: state.bots.map(bot => bot.id === '1004' ? { ...bot, activity: { state: 'active', label: 'Typing', expiresAt: Date.now() + 3.6e6 } }
          : bot.id === '1001' || bot.id === '1002' ? { ...bot, activity: { state: 'idle' } } : bot) };
    };
    const send = shell.send.bind(shell);
    shell.send = (channel, payload, ...rest) => send(channel, channel === 'workspace:state' ? overlay(payload) : payload, ...rest);
    const push = async () => send('workspace:state', overlay(await run('workspace.getState()')));

    const settle = async contents => {
      await contents.insertCSS('*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}');
      await contents.executeJavaScript('document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))');
      await sleep(300);
    };
    const shoot = async (name, contents = shell, width = WIDTH, height = HEIGHT) => {
      await settle(contents);
      const image = await contents.capturePage();
      assert.ok(!image.isEmpty(), `${name}: the page painted nothing`);
      // Retina and non-retina machines differ only in scale, so each shot is brought to its state's nominal pixel size.
      const fixed = image.getSize().width === width ? image : image.resize({ width, height, quality: 'best' });
      fs.writeFileSync(path.join(out, `${name}.png`), fixed.toPNG());
      console.log(`wrote ${name}.png`);
    };
    const wanted = name => !only || only === name;

    // The wizard is rendered by the real renderer, but driven locally here so entering its DIY card
    // cannot leave a half-configured server in the throwaway profile's later states. Boot-time state
    // broadcasts can ask the renderer to hide it again while a shot settles; the temporary rule keeps
    // the fixture visible without changing the wizard's own markup.
    const onboardingLock = await shell.insertCSS('#onboarding.hidden{display:flex!important}');
    const showOnboarding = async cloud => {
      await run(`renderOnboarding(false); render({ ...state, onboarding: true, activeTabId: '', canvasTab: 'browser', telegramStatus: 'offline', inApplications: true, cloud: ${JSON.stringify(cloud)} })`);
      await until(() => run(`!document.getElementById('onboarding').classList.contains('hidden')`), 'onboarding visible');
    };
    if (wanted('onboarding')) {
      await run('onboardingStep = 1');
      await showOnboarding({});
      await until(() => run(`document.getElementById('onboarding').textContent.includes('Welcome to Alan’s Workspace')`), 'onboarding first step');
      await shoot('onboarding');
    }
    if (wanted('connect-server') || wanted('connect-error')) {
      await showOnboarding({ diy: true, step: 'connect' });
      await until(() => run(`!!document.getElementById('ob-diy-host')`), 'own-server connect field');
      if (wanted('connect-server')) await shoot('connect-server');
      if (wanted('connect-error')) {
        await run(`(() => { const input = document.getElementById('ob-diy-host'); input.value = 'bad address'; document.querySelector('#onboarding .primary-button').click(); })()`);
        await until(() => run(`document.getElementById('onboarding').textContent.includes('Enter the server SSH address as user@Tailscale-IP')`), 'connect validation error');
        await shoot('connect-error');
      }
    }
    if (wanted('onboarding') || wanted('connect-server') || wanted('connect-error')) await run('renderOnboarding(false)');
    await shell.removeInsertedCSS(onboardingLock);

    await run(`workspace.command('settings', { nativeChatUrl: ${JSON.stringify(process.env.NATIVE_CHAT_URL)}, nativeChatKey: ${JSON.stringify(KEY)} })`);
    await until(async () => (await run('nativeChat.getState()')).configured, 'native chat configured');
    await run(`workspace.command('open-bot', { id: '1001', surface: 'native' })`);
    await until(async () => (await run('workspace.getState()')).chatTarget === 'native', 'native chat shown');
    await push();
    await until(() => run(`document.querySelectorAll('#bot-list .bot-row').length === ${bots.length}`), 'bot rows');
    if (wanted('home')) await shoot('home');
    if (wanted('narrow')) {
      const [minimumWidth, minimumHeight] = win.getMinimumSize();
      const narrowWidth = minimumWidth || 1120, narrowHeight = minimumHeight || 680;
      win.setContentSize(narrowWidth, narrowHeight);
      await until(() => run(`innerWidth === ${narrowWidth} && innerHeight === ${narrowHeight}`), 'minimum window size');
      await shoot('narrow', shell, narrowWidth, narrowHeight);
      win.setContentSize(WIDTH, HEIGHT);
      await until(() => run(`innerWidth === ${WIDTH} && innerHeight === ${HEIGHT}`), 'standard window size');
    }

    const conversation = await until(async () => (await run('nativeChat.getState()')).sessions?.find(s => s.title === 'pong: hello world'), 'the mock conversation');
    await run(`nativeChat.command('open', { sessionId: ${JSON.stringify(conversation.id)} })`);
    await until(() => run(`document.querySelectorAll('#native-pane .nc-row[data-id]').length > 1`), 'chat messages');
    // Rendering the long reply grows the list after the first paint, so each shot waits for the bottom to hold still.
    const bottom = async selector => {
      const edge = () => run(`(() => { const s = document.querySelector(${JSON.stringify(selector)}); s.scrollTop = s.scrollHeight; return s.scrollHeight; })()`);
      for (let last = -1, now = await edge(); now !== last; await sleep(250)) { last = now; now = await edge(); }
    };
    if (wanted('chat')) { await bottom('#native-pane .nc-scroll'); await shoot('chat'); }

    if (wanted('compact')) {
      // The chip shows when the send would compact first; the engine only knows context size on a live gateway.
      shell.send = (channel, payload, ...rest) => send(channel, channel === 'workspace:state' ? overlay(payload)
        : channel === 'native:state' ? { ...payload, compact: { usedTokens: 164000, windowTokens: 200000, idleSince: Date.now() } } : payload, ...rest);
      send('native:state', { ...(await run('nativeChat.getState()')), compact: { usedTokens: 164000, windowTokens: 200000, idleSince: Date.now() } });
      await until(() => run(`!document.querySelector('.nc-compact-chip')?.classList.contains('hidden')`), 'compact chip');
      await bottom('#native-pane .nc-scroll');
      await shoot('compact');
    }

    const settingsShots = [
      ['bots', 'settings-bots'], ['browser', 'settings-browser'], ['recordings', 'settings-recordings'],
      ['computer', 'settings-computer'], ['connections', 'settings-connections'], ['support', 'settings-updates'], ['about', 'settings-about'],
    ];
    if (wanted('settings') || settingsShots.some(([, name]) => wanted(name))) {
      await run(`document.getElementById('settings-fallback').click()`);
      await until(() => run(`!document.getElementById('modal').classList.contains('hidden')`), 'settings open');
      if (wanted('settings')) await shoot('settings');
      for (const [category, name] of settingsShots) {
        if (!wanted(name)) continue;
        if (!await run(`!!document.getElementById('settings-category-${category}')`)) { console.log(`skipped ${name}: category unavailable on this platform`); continue; }
        await run(`document.getElementById('settings-category-${category}').click()`);
        await until(() => run(`document.getElementById('settings-category-${category}')?.getAttribute('aria-selected') === 'true'`), `${name} category`);
        await run(`document.getElementById('settings-content').scrollTop = 0`);
        await shoot(name);
      }
      await run(`document.getElementById('modal-close').click()`);
    }

    if (wanted('newtab')) {
      const page = new BrowserWindow({ show: false, width: WIDTH, height: HEIGHT, useContentSize: true, backgroundColor: '#09090a', webPreferences: { sandbox: true, backgroundThrottling: false } });
      await page.loadFile(path.join(__dirname, '../src/newtab.html'));
      await shoot('newtab', page.webContents);
    }


    if (UNIFIED_STATES.some(wanted)) {
      await run(`workspace.command('settings', { unifiedThread: true })`);
      await until(async () => (await run('workspace.getState()')).chatTarget === 'unified', 'unified target');
      await until(() => run(`!document.getElementById('unified-pane').classList.contains('hidden') && !!document.querySelector('#unified-pane .uc-composer')`), 'unified pane');
      await until(async () => (await run('unifiedChat.getState()'))?.lanes?.['hermes-desktop']?.health === 'live', 'unified Hermes lane live');
      const unifiedState = () => run('unifiedChat.getState()');
      const unifiedRows = () => run(`[...document.querySelectorAll('#unified-pane .nc-list > .nc-row[data-lane]')].map(row => row.dataset.lane)`);
      const bindTelegram = async () => {
        if (!(await unifiedState())?.telegramBound) await run(`unifiedChat.command('telegramBinding', { sessionId: 'telegram_e3455601' })`);
        await until(async () => {
          const state = await unifiedState();
          return state?.telegramBound === true && state?.lanes?.telegram?.health === 'live' && state?.messages?.length === 10;
        }, 'bound unified thread loaded');
        await until(async () => {
          const lanes = await unifiedRows();
          return lanes.length === 10 && lanes.includes('telegram') && lanes.includes('hermes-desktop');
        }, 'unified rows painted');
        await bottom('#unified-pane .nc-scroll');
      };
      const unbindTelegram = async () => {
        if ((await unifiedState())?.telegramBound) await run(`unifiedChat.command('telegramBinding', { sessionId: '' })`);
        await until(async () => {
          const state = await unifiedState();
          return state?.telegramBound === false && state?.telegramCandidates?.length === 2;
        }, 'Telegram binding cleared');
      };

      if (wanted('unified')) {
        await bindTelegram();
        await shoot('unified');
      }
      if (wanted('unified-picker')) {
        await unbindTelegram();
        await until(async () => {
          const lanes = await unifiedRows();
          return lanes.length === 5 && lanes.every(lane => lane === 'hermes-desktop');
        }, 'unified Hermes rows painted');
        await bottom('#unified-pane .nc-scroll');
        await until(() => run(`document.querySelectorAll('#unified-pane .uc-bind-option').length === 2 && !document.querySelector('#unified-pane .uc-bind').classList.contains('hidden')`), 'Telegram picker');
        await shoot('unified-picker');
      }
      if (wanted('unified-busy')) {
        await bindTelegram();
        await run(`(() => { const box = document.querySelector('#unified-pane textarea'); box.value = 'Walk me through the release checks slowly.'; box.dispatchEvent(new Event('input')); box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
        await until(async () => {
          const state = await unifiedState();
          return state?.streaming && (state.streaming.text || '').length >= 18;
        }, 'unified reply streaming', 10000);
        await until(() => run(`!document.querySelector('#unified-pane .nc-stop').classList.contains('hidden')`), 'unified Stop button');
        await shoot('unified-busy');
      }
    }
    quitFixture();
  })().catch(error => { console.error(error); app.exit(1); });
}
