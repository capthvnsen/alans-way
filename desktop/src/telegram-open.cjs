'use strict';

function readRenderedTelegramChat() {
  const middle = document.querySelector('#MiddleColumn');
  const peerId = middle?.querySelector('.MiddleHeader [data-peer-id]')?.getAttribute('data-peer-id') || '';
  const composer = middle?.querySelector('#editable-message-text') || middle?.querySelector('.Composer [contenteditable="true"]') || middle?.querySelector('[contenteditable="true"]');
  let hasComposer = false, point = null, composerFocused = false;
  if (composer) {
    const rect = composer.getBoundingClientRect();
    const style = window.getComputedStyle(composer);
    hasComposer = rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    if (hasComposer) {
      point = { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
      composerFocused = document.activeElement === composer || composer.contains(document.activeElement);
    }
  }
  return { peerId, hasComposer, point, composerFocused };
}

function telegramRenderedChatScript() {
  return `(${readRenderedTelegramChat.toString()})()`;
}

function clearFocusedTelegramComposer() {
  const middle = document.querySelector('#MiddleColumn');
  const active = document.activeElement;
  if (!middle || !active || !middle.contains(active) || active.isContentEditable !== true) return false;
  try { return document.execCommand('undo') === true; } catch { return false; }
}

function clearTelegramComposerScript() {
  return `(${clearFocusedTelegramComposer.toString()})()`;
}

// Web A captures tgaddr at startup, not as an in-page username router. Use
// its native search to resolve accounts absent from the local chat list.
// This function is serialized into the Telegram page; keep it self-contained.
async function resolveUsername(username, timeoutMs, readRenderedChat) {
  const deadline = Date.now() + timeoutMs;
  const pause = () => new Promise(resolve => setTimeout(resolve, 100));
  const matches = user => (user?.usernames || []).some(item => item.isActive && item.username?.toLowerCase() === username.toLowerCase()) ||
    user?.username?.toLowerCase() === username.toLowerCase();
  const isBot = user => user?.isBot === true || user?.type === 'userTypeBot' || user?.type === 'bot';
  const setQuery = value => {
    const input = document.querySelector('#telegram-search-input');
    if (!input) throw Error('Telegram search is unavailable. Sign in or sync Telegram and try again.');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return input;
  };
  const readUser = () => new Promise(resolve => {
    let db, settled = false;
    const finish = value => { if (settled) return; settled = true; clearTimeout(timer); db?.close(); resolve(value); };
    const timer = setTimeout(() => finish(null), 1000);
    const request = indexedDB.open('tt-data');
    request.onupgradeneeded = () => { request.transaction.abort(); finish(null); };
    request.onerror = () => finish(null);
    request.onblocked = () => finish(null);
    request.onsuccess = () => {
      db = request.result;
      if (settled) { db.close(); return; }
      if (!db.objectStoreNames.contains('store')) return finish(null);
      const slot = new URL(location.href).searchParams.get('account');
      const key = slot && slot !== '1' ? `tt-global-state_${slot}` : 'tt-global-state';
      const get = db.transaction('store', 'readonly').objectStore('store').get(key);
      get.onerror = () => finish(null);
      get.onsuccess = () => finish(Object.values(get.result?.users?.byId || {}).find(matches) || null);
    };
  });
  try {
    // Focus can reset the query on the next render, even while the native
    // column is hidden. Let that transition settle before entering the name.
    const input = setQuery('');
    input.dispatchEvent(new FocusEvent('focus', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 350));
    setQuery(username);
    let bot;
    while (Date.now() < deadline) {
      const user = await readUser();
      const id = String(user?.id || '');
      // Local search results omit the username. Match their peer ID against
      // the verified cache entry, never their display name or result order.
      const row = /^\d{1,20}$/.test(id) && [...document.querySelectorAll('#LeftColumn .search-result')].find(el => {
        const handle = el.querySelector('.handle')?.textContent.trim().replace(/^@/, '').toLowerCase();
        return el.querySelector('[data-peer-id]')?.getAttribute('data-peer-id') === id && (!handle || handle === username.toLowerCase());
      });
      if (row) {
        if (!isBot(user)) throw Error(`@${username} is not a Telegram bot.`);
        bot = { id, isBot: true, username, name: [user.firstName, user.lastName].filter(Boolean).join(' ') || username };
        const button = row.querySelector('.ListItem-button');
        if (!button) break;
        button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
        button.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
        button.click();
        break;
      }
      await pause();
    }
    while (bot && Date.now() < deadline) {
      const correctChat = location.hash.slice(1).split('_')[0] === bot.id;
      // The hash changes before Web A replaces the previous chat. Its header
      // avatar carries the rendered peer ID; display names are not identity.
      const rendered = readRenderedChat();
      // A new bot has a primary footer action (Start) in place of a Composer.
      // Do not click it: opening a chat must leave first contact to the user.
      const control = document.querySelector('#MiddleColumn .Composer, #MiddleColumn button.Button.primary.fluid:not(:disabled)');
      if (correctChat && rendered.peerId === bot.id && control) return { ok: true, bot };
      await pause();
    }
    throw Error(`Telegram could not open @${username}. Check the username and connection, then try again.`);
  } catch (error) {
    return { ok: false, error: error.message };
  } finally {
    try { setQuery(''); } catch {}
  }
}

function telegramChatIdFromUrl(url) {
  let hash = '';
  try { hash = new URL(String(url || '')).hash.slice(1); } catch { return ''; }
  const match = /^(\d{1,20})(?:[_\/]\d+)?$/.exec(hash);
  if (!match || (match[1].length > 1 && match[1].startsWith('0'))) return '';
  return match[1];
}

function createTelegramOpenQueue(open, { timeoutMs = 20000, cancellationGraceMs = 1500, stop = () => {} } = {}) {
  let draining = false, queued = null, current = null;
  const createToken = () => {
    let release;
    const token = { aborted: false, reason: '', promise: new Promise(resolve => { release = resolve; }) };
    token.abort = reason => {
      if (token.aborted) return;
      token.aborted = true;
      token.reason = reason;
      release();
    };
    return token;
  };
  const abort = (job, reason) => {
    if (!job || job.token.aborted) return;
    job.token.abort(reason);
    try { stop(job.id, job.token); } catch {}
  };
  const bounded = job => {
    const underlying = Promise.resolve().then(() => job.token.aborted ? undefined : open(job.id, job.token));
    job.ready = new Promise(resolve => {
      let ready = false, graceTimer = null;
      const finish = () => {
        if (ready) return;
        ready = true;
        clearTimeout(graceTimer);
        resolve();
      };
      const grace = () => {
        if (ready || graceTimer) return;
        graceTimer = setTimeout(finish, cancellationGraceMs);
        graceTimer.unref?.();
      };
      underlying.then(finish, finish);
      job.token.promise.then(grace);
      if (job.token.aborted) grace();
    });
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (settle, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        settle(value);
      };
      const timer = setTimeout(() => {
        abort(job, 'timeout');
        finish(reject, new Error('Telegram did not open in time. Try again.'));
      }, timeoutMs);
      timer.unref?.();
      job.token.promise.then(() => {
        if (job.token.reason === 'superseded') finish(resolve, { skipped: true });
      });
      if (job.token.aborted) return finish(resolve, { skipped: true });
      underlying.then(
        result => finish(resolve, job.token.aborted ? { skipped: true } : result),
        error => {
          if (job.token.aborted && job.token.reason === 'superseded') finish(resolve, { skipped: true });
          else finish(reject, error);
        },
      );
    });
  };
  const drain = async () => {
    if (draining) return;
    draining = true;
    try {
      while (queued) {
        const job = queued;
        queued = null;
        current = job;
        try { job.resolve(await bounded(job)); }
        catch (error) { job.reject(error); }
        finally {
          await job.ready;
          if (current === job) current = null;
        }
      }
    } finally { draining = false; }
  };
  return id => {
    if (queued) queued.resolve({ skipped: true });
    if (current) abort(current, 'superseded');
    const job = { id, token: createToken() };
    const result = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
    queued = job;
    drain();
    return result;
  };
}

function openUsernameScript(username, timeoutMs = 15000) {
  return `(${resolveUsername.toString()})(${JSON.stringify(username)}, ${JSON.stringify(timeoutMs)}, ${readRenderedTelegramChat.toString()})`;
}

module.exports = { openUsernameScript, createTelegramOpenQueue, telegramChatIdFromUrl, telegramRenderedChatScript, clearTelegramComposerScript };
