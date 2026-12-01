'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createPointerFeed, createFeaturePoller } = require('../src/shell-support.cjs');
const { createActivityTracker, ACTIVITY_SOURCE } = require('../src/activity.cjs');

test('pointer feed sends only on movement, slows when still, and stops while hidden', async () => {
  let cursor = { x: 100, y: 200 };
  let clock = 1000;
  let reads = 0;
  const sent = [];
  const feed = createPointerFeed({
    activeMs: 10,
    idleMs: 60,
    stillAfterMs: 30,
    now: () => clock,
    read: () => { reads++; return { ...cursor }; },
    send: (pt) => sent.push(pt),
  });
  assert.equal(feed.running, false, 'does not run before visible');
  feed.setVisible(true);
  assert.equal(feed.running, true);

  await new Promise((r) => setTimeout(r, 25));
  assert.equal(sent.length, 1, 'initial position sent once');
  assert.deepEqual(sent[0], { x: 100, y: 200 });

  // Advance virtual clock past stillAfterMs while cursor stays still.
  clock += 50;
  const readsBeforeStill = reads;
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(sent.length, 1, 'still pointer sends zero IPC');
  assert.ok(reads - readsBeforeStill <= 4, `slowed polling while still (${reads - readsBeforeStill} reads)`);

  // Moving the pointer sends immediately and returns to active cadence.
  cursor = { x: 120, y: 205 };
  clock += 10;
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], { x: 120, y: 205 });

  // Hiding stops all polling completely.
  feed.setVisible(false);
  assert.equal(feed.running, false);
  const readsWhenHidden = reads;
  cursor = { x: 300, y: 400 };
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(reads, readsWhenHidden, 'zero wakeups while hidden');
  assert.equal(sent.length, 2, 'zero IPC while hidden');

  // Restoring resumes polling and picks up the new position.
  feed.setVisible(true);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2], { x: 300, y: 400 });
  feed.stop();
  assert.equal(feed.running, false);
});

test('pointer feed recovers cleanly after read returns null', async () => {
  let visible = false;
  const sent = [];
  const feed = createPointerFeed({
    activeMs: 10,
    idleMs: 50,
    stillAfterMs: 100,
    read: () => (visible ? { x: 5, y: 6 } : null),
    send: (pt) => sent.push(pt),
  });
  feed.setVisible(true);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(feed.running, false);
  assert.equal(sent.length, 0);

  visible = true;
  feed.setVisible(true);
  await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(sent, [{ x: 5, y: 6 }]);
  feed.stop();
});

test('activity tracker reports hasActive only when bridge or action leases exist', () => {
  const tracker = createActivityTracker();
  assert.equal(tracker.hasActive(), false);
  tracker.setContext({ accountId: '1', connected: true, bots: [{ id: '42', isBot: true }] });
  assert.equal(tracker.hasActive(), false);
  tracker.ingest({ version: 1, source: ACTIVITY_SOURCE, accountId: '1', type: 'ready', sequence: 1, observedAt: 1000 }, 1000);
  assert.equal(tracker.hasActive(), true);
  tracker.expire(20000);
  assert.equal(tracker.hasActive(), false);
});

test('activity loop backs off when visible and quiet, but never while activity or bot work is live', () => {
  const { createActivityBackoff } = require('../src/activity-backoff.cjs');
  let clock = 1000;
  const backoff = createActivityBackoff({ now: () => clock, activeMs: 10, idleMs: 40, idleAfterMs: 100, hiddenMs: 200 });
  const quiet = { visible: true, active: false, hasAgentTab: true, working: false };

  assert.equal(backoff.delay(quiet), 10);
  clock += 99;
  assert.equal(backoff.delay(quiet), 10);
  clock += 1;
  assert.equal(backoff.delay(quiet), 40, 'visible quiet polling slows after the idle threshold');

  backoff.wake();
  assert.equal(backoff.delay(quiet), 10, 'an activity signal restores the sharp cadence');
  clock += 150;
  assert.equal(backoff.delay({ ...quiet, working: true }), 10, 'bot work never backs off while visible');

  clock += 150;
  assert.equal(backoff.delay(quiet), 10, 'live work restarted the quiet clock');
  clock += 100;
  assert.equal(backoff.delay({ ...quiet, active: true }), 10, 'Telegram activity never backs off while visible');

  assert.equal(backoff.delay({ visible: false, active: false, hasAgentTab: false, working: false }), 200, 'hidden quiet polling keeps the slower hidden cadence');
  assert.equal(backoff.delay({ visible: false, active: false, hasAgentTab: true, working: false }), 10, 'an agent tab still keeps hidden polling sharp');
});

function fakeTimerHost() {
  const jobs = new Map();
  return {
    jobs,
    timers: {
      setTimeout(callback, ms) {
        const token = { unref() { return this; } };
        jobs.set(token, { callback, ms });
        return token;
      },
      clearTimeout(token) { jobs.delete(token); },
    },
    fire() {
      const [token, job] = jobs.entries().next().value || [];
      if (!job) return false;
      jobs.delete(token);
      job.callback();
      return true;
    },
  };
}
async function flushMicrotasks() { for (let n = 0; n < 6; n++) await Promise.resolve(); }

test('feature poller does not tick while unconfigured and restarts when configured', async () => {
  let configured = false, runs = 0;
  const host = fakeTimerHost();
  const poller = createFeaturePoller({ configured: () => configured, run: async () => { runs++; }, delay: 1000, timers: host.timers });
  poller.sync();
  assert.equal(poller.running, false);
  assert.equal(host.jobs.size, 0);

  configured = true;
  poller.sync();
  poller.sync();
  await flushMicrotasks();
  assert.equal(runs, 1, 'configuration starts one immediate poll');
  assert.equal(poller.running, true);
  assert.equal(host.jobs.size, 1);

  configured = false;
  poller.sync();
  assert.equal(poller.running, false);
  assert.equal(host.jobs.size, 0, 'the pending tick is cancelled');
  assert.equal(host.fire(), false);
  await flushMicrotasks();
  assert.equal(runs, 1, 'no work runs while unconfigured');

  configured = true;
  poller.sync();
  await flushMicrotasks();
  assert.equal(runs, 2, 'configuration restarts polling');
  assert.equal(host.jobs.size, 1);
  poller.stop();
});

test('delayed feature poller waits for its interval and stops cleanly', async () => {
  let configured = true, runs = 0;
  const host = fakeTimerHost();
  const poller = createFeaturePoller({ configured: () => configured, run: async () => { runs++; }, delay: 10000, immediate: false, timers: host.timers });
  poller.sync();
  assert.equal(runs, 0);
  assert.equal(host.jobs.size, 1);
  assert.equal(host.fire(), true);
  await flushMicrotasks();
  assert.equal(runs, 1);
  assert.equal(host.jobs.size, 1, 'the interval is rescheduled');
  configured = false;
  poller.sync();
  assert.equal(host.jobs.size, 0);
});

function telegramPreloadTimerFixture() {
  const ipcHandlers = {}, windowListeners = {};
  const intervals = [], clearedIntervals = [], timeouts = [], clearedTimeouts = [];
  const context = vm.createContext({
    require: (name) => name === 'electron'
      ? { ipcRenderer: { on(channel, callback) { ipcHandlers[channel] = callback; }, send() {} }, contextBridge: { executeInMainWorld() {} } }
      : require(path.join(__dirname, '../src', name)),
    location: { origin: 'https://web.telegram.org', pathname: '/other', href: 'https://web.telegram.org/other', hash: '' },
    window: { addEventListener(name, callback) { windowListeners[name] = callback; } },
    navigator: { onLine: true }, URL,
    document: { createElement: () => ({ }), head: { appendChild() {} }, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, body: { classList: { toggle() {} } } },
    setTimeout(callback, ms) { const token = { callback, ms }; timeouts.push(token); return token; },
    clearTimeout(token) { if (token) clearedTimeouts.push(token); },
    setInterval(callback, ms) { const token = { callback, ms }; intervals.push(token); return token; },
    clearInterval(token) { if (token) clearedIntervals.push(token); },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/telegram-preload.cjs'), 'utf8'), context);
  return { ipcHandlers, windowListeners, intervals, clearedIntervals, timeouts, clearedTimeouts };
}

test('telegram activity heartbeat stops in the hidden poll tier and resumes when visible', () => {
  const fixture = telegramPreloadTimerFixture();
  fixture.windowListeners.DOMContentLoaded();
  assert.equal(fixture.intervals.length, 1, 'visible polling starts the heartbeat');
  assert.equal(fixture.timeouts.length, 1, 'visible polling starts the catalog poll');

  fixture.ipcHandlers['workspace:poll-tier']({}, 'hidden');
  assert.deepEqual(fixture.clearedIntervals, [fixture.intervals[0]], 'hiding clears the heartbeat');
  assert.equal(fixture.intervals.length, 1, 'hiding starts no replacement heartbeat');
  assert.deepEqual(fixture.clearedTimeouts, [fixture.timeouts[0]], 'hiding clears the page-owned catalog poll');

  fixture.ipcHandlers['workspace:poll-tier']({}, 'idle');
  assert.equal(fixture.intervals.length, 2, 'returning to a visible tier restarts the heartbeat');
  assert.equal(fixture.timeouts.length, 2, 'returning to a visible tier restarts the catalog poll');
});
