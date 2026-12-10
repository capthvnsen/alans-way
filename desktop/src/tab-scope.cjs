'use strict';

(() => {
// Browser tabs belong either to the user (visible with every bot) or to one
// bot (visible only while that bot is being viewed). Tabs also age out after
// twelve hours without use; the decision is pure so startup and tests share it.
const STALE_TAB_AFTER_MS = 12 * 60 * 60 * 1000;

function tabVisibleForBot(tab, viewedBotId) {
  return tab.owner !== 'bot' || (!!viewedBotId && tab.botId === viewedBotId);
}

function visibleTabs(tabs, viewedBotId) {
  return tabs.filter(tab => tabVisibleForBot(tab, viewedBotId));
}

function needsHuman(tab) {
  return tab.handback?.state === 'awaiting_human' || tab.pendingApproval === true || tab.approvalPending === true;
}

function botWorking(tab, now) {
  if (tab.owner !== 'bot' || tab.controller !== 'agent') return false;
  if (tab.agentBusy === true || tab.loading === true || (tab.pendingActions || 0) > 0) return true;
  const activity = Math.max(Number(tab.agentSince) || 0, Number(tab.lastAgentActivity) || 0);
  return activity > 0 && now - activity < STALE_TAB_AFTER_MS;
}

function purgeTab(tab, now) {
  if (tab.pinned === true || tab.onScreen === true) return false;
  const lastUsedAt = Number(tab.lastUsedAt);
  if (!Number.isFinite(lastUsedAt) || lastUsedAt <= 0 || now - lastUsedAt < STALE_TAB_AFTER_MS) return false;
  if (needsHuman(tab) || botWorking(tab, now)) return false;
  return true;
}

function partitionStaleTabs(tabs, now) {
  const keep = [], purge = [];
  for (const tab of tabs) (purgeTab(tab, now) ? purge : keep).push(tab);
  return { keep, purge };
}

const api = { STALE_TAB_AFTER_MS, tabVisibleForBot, visibleTabs, partitionStaleTabs, purgeTab };
if (typeof window === 'object') window.TabScope = api;
if (typeof module === 'object' && module.exports) module.exports = api;

})();
