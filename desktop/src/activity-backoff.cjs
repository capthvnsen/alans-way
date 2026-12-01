'use strict';

// The activity loop has work only while a Telegram activity lease or bot-work
// signature is live. Once those are quiet it can poll less often; wake() is
// for the existing activity signals that make it sharp again.
function createActivityBackoff({ now = Date.now, activeMs = 500, idleMs = 2000, idleAfterMs = 10000, hiddenMs = 5000 } = {}) {
  let idleSince = 0;
  function wake() { idleSince = 0; }
  function delay({ visible, active, hasAgentTab, working }) {
    const time = now();
    if (active || working) idleSince = 0;
    else if (!idleSince) idleSince = time;
    if (!visible && !active && !hasAgentTab) return hiddenMs;
    if (active || working) return activeMs;
    return time - idleSince >= idleAfterMs ? idleMs : activeMs;
  }
  return { delay, wake };
}

module.exports = { createActivityBackoff };
