'use strict';

// Setup, migration and update operations can outlive the window. Keep their
// exact child handles in one place so quit can stop them without pattern kills
// or waiting for remote work to finish.
const liveChildren = new Set();

function trackChild(child) {
  if (!child || typeof child.once !== 'function') return child;
  liveChildren.add(child);
  const release = () => { liveChildren.delete(child); };
  child.once('close', release);
  child.once('error', release);
  return child;
}

function killTrackedChildren() {
  const children = [...liveChildren];
  liveChildren.clear();
  for (const child of children) { try { child.kill(); } catch {} }
  return children.length;
}

module.exports = { trackChild, killTrackedChildren, trackedChildCount: () => liveChildren.size };
