'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { STALE_TAB_AFTER_MS, visibleTabs, partitionStaleTabs, purgeTab } = require('../src/tab-scope.cjs');

test('user tabs are always listed; a bot tab only appears with its own bot', () => {
  const tabs = [
    { id: 'user', owner: 'user', botId: 'bot-a' },
    { id: 'a', owner: 'bot', botId: 'bot-a' },
    { id: 'b', owner: 'bot', botId: 'bot-b' },
  ];
  assert.deepEqual(visibleTabs(tabs, 'bot-a').map(tab => tab.id), ['user', 'a']);
  assert.deepEqual(visibleTabs(tabs, 'bot-b').map(tab => tab.id), ['user', 'b']);
  assert.deepEqual(visibleTabs(tabs, '').map(tab => tab.id), ['user']);
});

test('the purge decision closes only unpinned tabs unused for twelve hours', () => {
  const now = 1_000_000_000_000;
  const old = now - STALE_TAB_AFTER_MS;
  const fresh = now - STALE_TAB_AFTER_MS + 1;
  const tabs = [
    { id: 'old', lastUsedAt: old },
    { id: 'boundary-fresh', lastUsedAt: fresh },
    { id: 'pinned', lastUsedAt: old, pinned: true },
    { id: 'screen', lastUsedAt: old, onScreen: true },
    { id: 'missing-time' },
  ];
  const result = partitionStaleTabs(tabs, now);
  assert.deepEqual(result.purge.map(tab => tab.id), ['old']);
  assert.deepEqual(result.keep.map(tab => tab.id), ['boundary-fresh', 'pinned', 'screen', 'missing-time']);
});

test('a waiting or actively working bot tab is exempt from the purge', () => {
  const now = 1_000_000_000_000, old = now - STALE_TAB_AFTER_MS - 1;
  assert.equal(purgeTab({ owner: 'bot', controller: 'human', lastUsedAt: old, handback: { state: 'awaiting_human' } }, now), false);
  assert.equal(purgeTab({ owner: 'bot', controller: 'agent', lastUsedAt: old, agentBusy: true }, now), false);
  assert.equal(purgeTab({ owner: 'bot', controller: 'agent', lastUsedAt: old, lastAgentActivity: now - 1000 }, now), false);
  assert.equal(purgeTab({ owner: 'bot', controller: 'agent', lastUsedAt: old, agentSince: 1, lastAgentActivity: 1 }, now), true);
});
