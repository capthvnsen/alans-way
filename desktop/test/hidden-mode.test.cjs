// The settings-persistence hidden-mode failure ('Timed out: frozen index'):
// preloaded with NODE_OPTIONS, hidden-mode captured the real electron module
// before the suite's fixture interposed its own, so windows built through
// newWindow bypassed the fixture's BrowserWindow subclass and its ownedWindows
// registry stayed empty forever. The constructor must resolve at call time.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

test('newWindow builds the window through the electron module resolvable at call time', () => {
  const hidden = require('../src/hidden-mode.cjs');
  const made = [];
  class FakeWindow { constructor(options) { made.push(options); } }
  const rawLoad = Module._load;
  Module._load = function (request, ...args) {
    if (request === 'electron') return { BrowserWindow: FakeWindow };
    return rawLoad.call(this, request, ...args);
  };
  try {
    hidden.newWindow({ show: true, webPreferences: {} });
  } finally {
    Module._load = rawLoad;
  }
  assert.equal(made.length, 1, 'a harness interposing the electron module must own the windows made through this seam');
});

test('window options pass through unchanged outside hidden mode', () => {
  const hidden = require('../src/hidden-mode.cjs');
  const options = { show: true, width: 800, webPreferences: { sandbox: true } };
  assert.equal(hidden.windowOptions(options), options);
});
