'use strict';
// Unified per-bot chat thread (renderer side): a plain-DOM projection of state
// merged in main. It holds no gateway credentials and sends only through callbacks.
(() => {
  const parts = typeof module !== 'undefined' && module.exports ? require('./chat-parts.js') : window.ChatParts;
  const gatewayList = typeof module !== 'undefined' && module.exports ? require('./gateway-list.js') : window.GatewayList;
  const {
    el, button, createMarkdownView, dayLabel, GAP, CHUNK,
    reconcileChildren, bindComposer, messageBubble,
  } = parts;
  const LANES = gatewayList.GATEWAYS.map((gateway) => gateway.id);
  const labelOf = (lane) => gatewayList.labelOf(lane);
  const LANE_REASON = { signin: 'Signed out', offline: 'Offline', syncing: 'Syncing' };

  function create({
    root,
    md,
    onSend = () => {},
    onSendVia = () => {},
    onRetry = () => {},
    onDelete = () => {},
    onCancel = () => {},
    onStop = () => {},
    onCopy = () => {},
    onOpenLink = () => {},
    onOpenHermesDesktop = () => {},
    onChooseTelegram = () => {},
  }) {
    if (!root || !md) throw new Error('unified chat needs {root, md}');
    let state = null, disposed = false;
    let shown = CHUNK, pinned = true, growing = false;
    let nodes = new Map(), threadSig = '', liveSig = '', stateSig = '';
    let seenBot = false, currentBot = '', pickerOpen = false, choosingTelegram = '', bindSig = '';
    const drafts = new Map();

    root.replaceChildren();
    root.classList.add('uc-root');
    root.setAttribute('aria-label', 'Unified chat');
    const telegramLine = el('div', 'uc-telegram-line');
    const telegramLabel = el('span', 'uc-telegram-label');
    const telegramTitle = el('span', 'uc-telegram-title');
    const changeTelegram = button('uc-change-telegram hidden', 'Change', () => {
      pickerOpen = true;
      renderTelegramBinding();
      bindRow.querySelector('.uc-bind-option')?.focus();
    });
    changeTelegram.setAttribute('aria-label', 'Change Telegram chat');
    telegramLine.append(telegramLabel, telegramTitle, changeTelegram);
    const laneNotice = el('div', 'nc-conn hidden');
    laneNotice.setAttribute('role', 'status');
    const bindRow = el('div', 'uc-bind hidden');
    bindRow.setAttribute('role', 'group');
    bindRow.setAttribute('aria-label', 'Telegram chat choice');
    const scroller = el('div', 'nc-scroll');
    scroller.setAttribute('role', 'log');
    scroller.setAttribute('aria-label', 'Messages');
    const list = el('div', 'nc-list'), live = el('div', 'nc-live'), empty = el('div', 'nc-empty hidden');
    scroller.append(empty, list, live);
    const jump = button('nc-jump hidden', 'Jump to latest', () => { pinned = true; toBottom(); jump.classList.add('hidden'); });
    const middle = el('div', 'nc-body');
    middle.append(scroller, jump);
    const hint = el('div', 'nc-hint hidden', 'Wait for the reply to finish, or press Stop');
    hint.setAttribute('role', 'status');
    middle.append(hint);
    const sendNote = el('div', 'uc-send-note hidden');
    sendNote.setAttribute('role', 'status');
    const composer = el('form', 'nc-composer uc-composer');
    const textarea = document.createElement('textarea');
    textarea.rows = 1;
    textarea.dir = 'auto';
    textarea.placeholder = 'Message';
    textarea.setAttribute('aria-label', 'Message');
    const viaWrap = el('div', 'uc-via-wrap');
    const viaButton = button('uc-via', '', () => setMenuOpen(viaMenu.classList.contains('hidden'), true));
    viaButton.setAttribute('aria-haspopup', 'menu');
    viaButton.setAttribute('aria-expanded', 'false');
    const viaMenu = el('div', 'menu uc-via-menu hidden');
    viaMenu.setAttribute('role', 'menu');
    viaMenu.setAttribute('aria-label', 'Send via');
    viaWrap.append(viaButton, viaMenu);
    const sendBtn = el('button', 'nc-send');
    sendBtn.type = 'submit';
    sendBtn.title = 'Send';
    sendBtn.setAttribute('aria-label', 'Send');
    sendBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 19V5m0 0-6 6m6-6 6 6"/></svg>';
    const stopBtn = button('nc-stop hidden', '', () => onStop());
    stopBtn.title = 'Stop';
    stopBtn.setAttribute('aria-label', 'Stop');
    stopBtn.append(el('span', 'nc-stop-square'));
    composer.append(textarea, viaWrap, sendBtn, stopBtn);
    root.append(telegramLine, laneNotice, bindRow, middle, sendNote, composer);

    const botKey = () => currentBot || 'new';
    const laneState = (lane) => state?.lanes?.[lane] || {};
    const laneEntries = () => LANES
      .filter((lane) => state?.lanes?.[lane] && laneState(lane).health !== 'unavailable')
      .map((lane) => ({ lane, ...laneState(lane) }));
    const sendLane = () => {
      const lane = state?.sendVia || '';
      return lane && laneState(lane).sendable ? lane : '';
    };

    async function sendText(text, fromComposer = false) {
      const lane = sendLane();
      if (!String(text).trim() || !lane) return;
      const key = botKey();
      pinned = true;
      try { await onSend({ lane, text: String(text) }); }
      catch {
        if (!fromComposer || drafts.get(key)) return;
        drafts.set(key, String(text));
        if (botKey() === key && !textarea.value) { textarea.value = String(text); grow(); }
      }
    }
    const ctx = {
      openLink: (url) => onOpenLink(url),
      copy: (text, node) => {
        onCopy(text);
        if (node) {
          const before = node.textContent;
          node.textContent = 'Copied';
          setTimeout(() => { node.textContent = before; }, 1200);
        }
      },
      send: (text) => sendText(text),
      openHermesDesktop: () => onOpenHermesDesktop(),
    };
    const markdown = createMarkdownView(md, ctx);
    const fillMarkdown = markdown.fillMarkdown;

    root.addEventListener('click', (event) => {
      const link = event.target.closest?.('a[href]');
      if (!link || !root.contains(link)) return;
      event.preventDefault();
      ctx.openLink(link.href);
    });
    root.addEventListener('auxclick', (event) => { if (event.target.closest?.('a[href]')) event.preventDefault(); });

    const composerKeys = bindComposer({
      composer,
      textarea,
      onInput: () => drafts.set(botKey(), textarea.value),
      onEnter: () => composer.requestSubmit(),
      onSubmit: () => {
        const text = textarea.value;
        if (!text.trim() || !sendLane()) return;
        textarea.value = '';
        drafts.delete(botKey());
        grow();
        sendText(text, true);
      },
    });
    const grow = composerKeys.grow;
    let hintTimer;
    textarea.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.shiftKey || composerKeys.composing() || event.isComposing || !state?.streaming || !textarea.value.trim()) return;
      hint.classList.remove('hidden');
      clearTimeout(hintTimer);
      hintTimer = setTimeout(() => hint.classList.add('hidden'), 4000);
    });

    function laneTag(lane) {
      const tag = el('span', 'uc-lane-tag');
      tag.setAttribute('aria-hidden', 'true');
      const glyph = el('span', `uc-lane-glyph uc-lane-glyph-${lane}`);
      glyph.setAttribute('aria-hidden', 'true');
      if (lane === 'telegram') glyph.innerHTML = gatewayList.GATEWAY_LOGOS.telegram;
      tag.append(glyph, document.createTextNode(labelOf(lane)));
      return tag;
    }
    function hiddenLaneName(lane) {
      return el('span', 'sr-only', `${labelOf(lane)} message`);
    }
    function rowFor(m, cont, showTag) {
      const row = messageBubble({ ...m, id: m.key }, cont, {
        fillMarkdown,
        copy: ctx.copy,
        action: (name, message) => {
          if (name === 'retry') onRetry(message.key);
          else if (name === 'delete') onDelete(message.key);
          else if (name === 'cancel') onCancel(message.key);
        },
        deleteAction: 'delete',
      });
      row.dataset.key = m.key;
      row.dataset.lane = m.lane;
      row.prepend(hiddenLaneName(m.lane));
      if (showTag) row.prepend(laneTag(m.lane));
      return row;
    }

    // Newest `shown` messages. A lane caption opens each run; repeats inside a
    // same-lane, same-side run stay available only to assistive technology.
    function renderThread() {
      const messages = state?.messages || [];
      const start = Math.max(0, messages.length - shown);
      const next = new Map(), wanted = [];
      const use = (key, make) => { const node = nodes.get(key) || make(); next.set(key, node); wanted.push(node); };
      let prev = start > 0 ? messages[start - 1] : null;
      for (let i = start; i < messages.length; i++) {
        const m = messages[i];
        const gap = !prev || m.ts - prev.ts > GAP;
        if (gap && m.ts) use(`t|${m.key}`, () => el('div', 'nc-time', dayLabel(m.ts)));
        const sameRun = prev && prev.role === m.role && prev.lane === m.lane;
        const cont = !gap && sameRun;
        use(`m|${m.key}|${m.lane}|${m.role}|${m.state || ''}|${m.text.length}|${cont ? 1 : 0}|${sameRun ? 0 : 1}`, () => rowFor(m, cont, !sameRun));
        prev = m;
      }
      nodes = next;
      const anchor = pinned || growing ? null : scrollAnchor();
      reconcileChildren(list, wanted);
      if (anchor) restoreScroll(anchor);
    }

    let streamRow = null, streamBody = null, streamLane = '';
    function renderStreaming() {
      const streaming = state?.streaming;
      if (!streaming) {
        live.replaceChildren();
        streamRow = streamBody = null;
        streamLane = '';
        return;
      }
      const children = [];
      if (streaming.text) {
        const last = (state?.messages || []).at(-1);
        const cont = last && last.lane === streaming.lane && last.role === 'assistant';
        const rowClass = `nc-row assistant streaming${cont ? ' cont' : ''}`;
        if (streamLane !== streaming.lane || !streamRow || streamRow.className !== rowClass) {
          streamLane = streaming.lane;
          streamRow = el('div', rowClass);
          streamRow.dataset.lane = streaming.lane;
          streamBody = el('div', 'nc-bubble');
          streamRow.append(hiddenLaneName(streaming.lane));
          if (!cont) streamRow.prepend(laneTag(streaming.lane));
          streamRow.append(streamBody);
        }
        fillMarkdown(streamBody, streaming.text, true);
        children.push(streamRow);
      } else {
        const line = el('div', 'nc-status');
        line.append(el('span', 'nc-dots'), document.createTextNode('Thinking'));
        children.push(line);
      }
      live.replaceChildren(...children);
    }

    const toBottom = () => { scroller.scrollTop = scroller.scrollHeight; };
    const offsetOf = (node) => node.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    const scrollAnchor = () => {
      const row = [...list.children].find((node) => node.dataset.key && offsetOf(node) + node.offsetHeight > scroller.scrollTop);
      return { key: row?.dataset.key || '', delta: row ? scroller.scrollTop - offsetOf(row) : 0, top: scroller.scrollTop };
    };
    const restoreScroll = (anchor) => {
      const row = anchor.key && [...list.children].find((node) => node.dataset.key === anchor.key);
      scroller.scrollTop = row ? offsetOf(row) + anchor.delta : anchor.top;
    };
    let follow = { observe: () => {}, disconnect: () => {} };
    if (typeof ResizeObserver === 'function') {
      follow = new ResizeObserver(() => { if (pinned) toBottom(); });
      for (const node of [scroller, list, live]) follow.observe(node);
    }
    scroller.addEventListener('scroll', () => {
      pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
      if (pinned) jump.classList.add('hidden');
      if (scroller.scrollTop < 800 && !growing) growOlder();
    }, { passive: true });
    function messagesSignature() {
      return JSON.stringify([shown, (state?.messages || []).map((m) => [m.key, m.lane, m.role, m.text, m.ts, m.state || ''])]);
    }
    function growOlder() {
      const total = state?.messages?.length || 0;
      if (shown >= total) return;
      growing = true;
      const fromBottom = scroller.scrollHeight - scroller.scrollTop;
      shown = Math.min(total, shown + CHUNK);
      renderThread();
      threadSig = messagesSignature();
      scroller.scrollTop = scroller.scrollHeight - fromBottom;
      growing = false;
    }

    const closeMenu = () => {
      viaMenu.classList.add('hidden');
      viaButton.setAttribute('aria-expanded', 'false');
    };
    function enabledItems() {
      return [...viaMenu.children].filter((item) => !item.disabled);
    }
    function focusMenuItem(which) {
      const items = enabledItems();
      const item = which === 'last' ? items.at(-1) : items.find((entry) => entry.getAttribute('aria-checked') === 'true') || items[0];
      item?.focus();
    }
    function setMenuOpen(open, focus = false) {
      if (open && !laneEntries().length) open = false;
      viaMenu.classList.toggle('hidden', !open);
      viaButton.setAttribute('aria-expanded', String(open));
      if (open) {
        renderPicker();
        if (focus) focusMenuItem('first');
      }
    }
    function chooseLane(lane) {
      if (!laneState(lane).sendable) return;
      closeMenu();
      viaButton.focus();
      onSendVia(lane);
    }
    function renderPicker() {
      const entries = laneEntries();
      const signature = JSON.stringify([state?.sendVia || '', entries.map((entry) => [entry.lane, entry.health, !!entry.sendable, entry.reason || ''])]);
      if (viaMenu.dataset.signature === signature && viaMenu.childElementCount) return;
      viaMenu.dataset.signature = signature;
      const focused = viaMenu.contains(document.activeElement) ? document.activeElement.dataset.lane : '';
      viaMenu.replaceChildren();
      for (const entry of entries) {
        const item = button('menu-item uc-via-item', '', () => chooseLane(entry.lane));
        item.dataset.lane = entry.lane;
        item.tabIndex = -1;
        item.disabled = !entry.sendable;
        item.setAttribute('role', 'menuitemradio');
        item.setAttribute('aria-checked', String(entry.lane === state?.sendVia));
        const label = el('span', 'uc-via-label', labelOf(entry.lane));
        const check = el('span', 'uc-via-check', '✓');
        check.setAttribute('aria-hidden', 'true');
        item.append(label);
        if (!entry.sendable) {
          const reason = String(entry.reason || LANE_REASON[entry.health] || 'Not available').slice(0, 160);
          item.append(el('span', 'uc-via-reason', reason));
          item.setAttribute('aria-label', `${labelOf(entry.lane)}, ${reason}`);
        }
        item.append(check);
        viaMenu.append(item);
      }
      if (focused) [...viaMenu.children].find((item) => item.dataset.lane === focused && !item.disabled)?.focus();
    }
    viaButton.addEventListener('keydown', (event) => {
      if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
      event.preventDefault();
      setMenuOpen(true, false);
      focusMenuItem(event.key === 'ArrowUp' ? 'last' : 'first');
    });
    viaMenu.addEventListener('keydown', (event) => {
      const items = enabledItems(), at = items.indexOf(document.activeElement);
      if (event.key === 'Tab') { closeMenu(); return; }
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMenu();
        viaButton.focus();
        return;
      }
      const next = items[{ ArrowDown: Math.min(items.length - 1, at + 1), ArrowUp: Math.max(0, at - 1), Home: 0, End: items.length - 1 }[event.key]];
      if (next) { event.preventDefault(); next.focus(); }
    });
    const outside = (event) => { if (!viaWrap.contains(event.target)) closeMenu(); };
    document.addEventListener('pointerdown', outside);
    root.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || viaMenu.classList.contains('hidden')) return;
      event.preventDefault();
      event.stopPropagation();
      closeMenu();
      viaButton.focus();
    });

    function renderLaneNotice() {
      const notes = [];
      for (const lane of LANES) {
        const health = laneState(lane).health;
        if (health === 'offline') notes.push(`${labelOf(lane)} is offline.`);
        if (health === 'signin') notes.push(`${labelOf(lane)} is signed out.`);
      }
      laneNotice.textContent = notes.join(' ');
      laneNotice.classList.toggle('hidden', !notes.length);
    }
    function noSendReason() {
      const entries = laneEntries();
      if (!entries.length) return 'No gateway can send right now.';
      const healths = new Set(entries.map((entry) => entry.health));
      if (healths.size === 1 && healths.has('signin')) return 'Sign in to send.';
      if (healths.size === 1 && healths.has('offline')) return 'You are offline.';
      if (healths.size === 1 && healths.has('syncing')) return 'Still syncing. Try again in a moment.';
      return 'No gateway can send right now.';
    }
    function chooseTelegram(sessionId) {
      if (choosingTelegram) return;
      choosingTelegram = sessionId;
      renderTelegramBinding();
      Promise.resolve(onChooseTelegram(sessionId)).then(() => { pickerOpen = false; }, () => {}).finally(() => {
        choosingTelegram = '';
        renderTelegramBinding();
      });
    }
    function renderTelegramBinding() {
      const candidates = Array.isArray(state?.telegramCandidates) ? state.telegramCandidates.filter((candidate) => candidate?.id) : [];
      const bound = state?.telegramBound === true;
      const noneFound = !bound && Array.isArray(state?.telegramCandidates) && !candidates.length;
      changeTelegram.classList.toggle('hidden', !bound);
      telegramLabel.textContent = bound ? 'Telegram:' : noneFound ? 'No Telegram chat found for this server yet.' : '';
      telegramTitle.textContent = bound ? state?.telegramTitle || 'Telegram chat' : '';
      telegramTitle.classList.toggle('hidden', !bound);

      const open = candidates.length > 0 && (!bound || pickerOpen);
      bindRow.classList.toggle('hidden', !open);
      if (!open) {
        bindSig = '';
        bindRow.replaceChildren();
        return;
      }
      const signature = JSON.stringify([bound, pickerOpen, choosingTelegram, candidates.map((candidate) => [candidate.id, candidate.title, candidate.lastActive])]);
      if (signature === bindSig) return;
      const focused = bindRow.contains(document.activeElement) ? document.activeElement.dataset.sessionId : '';
      bindSig = signature;
      bindRow.replaceChildren();
      const label = el('div', 'uc-bind-label', 'Which Telegram chat is this bot?');
      const options = el('div', 'uc-bind-options');
      for (const candidate of candidates) {
        const item = button('uc-bind-option', '', () => chooseTelegram(candidate.id));
        item.dataset.sessionId = candidate.id;
        item.disabled = !!choosingTelegram;
        const titleText = String(candidate.title || 'Telegram chat').slice(0, 80);
        const timeText = candidate.lastActive ? dayLabel(candidate.lastActive) : '';
        item.setAttribute('aria-label', `Use ${titleText}${timeText ? `, last message ${timeText}` : ''}`);
        item.append(el('span', 'uc-bind-title', titleText));
        if (timeText) item.append(el('span', 'uc-bind-time', timeText));
        options.append(item);
      }
      bindRow.append(label, options);
      if (focused) [...options.children].find((item) => item.dataset.sessionId === focused && !item.disabled)?.focus();
    }

    bindRow.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !pickerOpen || state?.telegramBound !== true) return;
      event.preventDefault();
      event.stopPropagation();
      pickerOpen = false;
      renderTelegramBinding();
      changeTelegram.focus();
    });

    function renderComposer() {
      const lane = sendLane();
      const running = !!state?.streaming;
      textarea.disabled = !lane && !running;
      sendBtn.disabled = !lane;
      sendBtn.classList.toggle('hidden', running);
      stopBtn.classList.toggle('hidden', !running);
      sendNote.textContent = lane || running ? '' : noSendReason();
      sendNote.classList.toggle('hidden', !!lane || running);
      const entries = laneEntries();
      viaButton.disabled = !entries.length;
      const viaLane = state?.sendVia || state?.streaming?.lane || '';
      viaButton.textContent = viaLane ? `via ${labelOf(viaLane)}` : 'Send via';
      renderPicker();
    }

    function render() {
      if (!state) return;
      root.setAttribute('aria-label', `${state.botName || 'Bot'} unified chat`);
      renderLaneNotice();
      renderTelegramBinding();
      renderComposer();
      const count = state.messages?.length || 0;
      const emptyText = count || state.streaming ? '' : 'No messages yet. Say hello.';
      empty.textContent = emptyText;
      empty.classList.toggle('hidden', !emptyText);
      const key = messagesSignature();
      if (key !== threadSig) { threadSig = key; renderThread(); }
      const liveKey = JSON.stringify(state.streaming || null);
      if (liveKey !== liveSig) { liveSig = liveKey; renderStreaming(); }
      if (pinned) toBottom();
      else jump.classList.remove('hidden');
    }

    function stateSignature(next) {
      return JSON.stringify({
        botId: next.botId || '',
        botName: next.botName || '',
        messages: (next.messages || []).map((m) => [m.key, m.lane, m.sessionId, m.rowId, m.role, m.text, m.ts, m.state || '']),
        lanes: LANES.map((lane) => [lane, next.lanes?.[lane]?.health || '', next.lanes?.[lane]?.sendable === true, next.lanes?.[lane]?.reason || '']),
        sendVia: next.sendVia || '',
        streaming: next.streaming ? [next.streaming.lane || '', next.streaming.text || ''] : null,
        telegramBound: next.telegramBound === true,
        telegramTitle: next.telegramTitle || '',
        telegramCandidates: next.telegramCandidates && next.telegramCandidates.map((candidate) => [candidate.id || '', candidate.title || '', candidate.lastActive || 0]),
      });
    }
    function resetForBot(key) {
      shown = CHUNK;
      pinned = true;
      nodes = new Map();
      list.replaceChildren();
      threadSig = liveSig = '';
      streamRow = streamBody = null;
      streamLane = '';
      pickerOpen = false;
      choosingTelegram = '';
      bindSig = '';
      textarea.value = drafts.get(key) || '';
      grow();
    }
    function setState(next) {
      if (disposed || !next) return;
      const key = next.botId || '';
      if (!seenBot || key !== currentBot) {
        currentBot = key;
        seenBot = true;
        resetForBot(botKey());
      }
      const signature = stateSignature(next);
      if (signature === stateSig) return;
      stateSig = signature;
      state = next;
      render();
    }

    return {
      setState,
      dispose() {
        if (disposed) return;
        disposed = true;
        document.removeEventListener('pointerdown', outside);
        follow.disconnect();
        root.replaceChildren();
        root.classList.remove('uc-root');
      },
    };
  }

  const exported = { create };
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
  else window.UnifiedChat = exported;
})();
