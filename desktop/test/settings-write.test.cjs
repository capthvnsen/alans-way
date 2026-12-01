'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { writePrivateJson } = require('../src/shell-support.cjs');

const SAVE_ERROR = "Could not save settings. Check free disk space and that the app's data folder is writable.";
const source = fs.readFileSync(require.resolve('../src/main.cjs'), 'utf8');

function settingsWriteFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-write-test-'));
  const blocker = path.join(root, 'not-a-directory');
  fs.writeFileSync(blocker, 'occupied');
  const userData = path.join(blocker, 'userData');
  const start = source.indexOf('// Settings alone use a staged commit;');
  const end = source.indexOf('// Hermes keeps the prompt cache', start);
  assert.ok(start >= 0 && end > start, 'settings persistence section exists');
  const context = vm.createContext({
    isQuitting: true, win: null, snapshotBrowserTabs: () => [],
    fs, path, app: { getPath: () => userData }, writePrivateJson,
    prefsSaver: { seed() {} }, getState: () => ({}),
  });
  vm.runInContext(source.slice(start, end), context);
  return { context, root };
}

test('an explicit settings write rejection uses the visible save error', () => {
  const { context, root } = settingsWriteFixture();
  try {
    assert.throws(() => vm.runInContext('persistSettingsPreferences({ autoOpenLinks: false })', context), new Error(SAVE_ERROR));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a rejected settings write stays failed even when saved state cannot be read', () => {
  const { context, root } = settingsWriteFixture();
  try {
    const receipt = vm.runInContext(`settingsWriteReceipt({ record: { status: 'failed', detail: ${JSON.stringify(SAVE_ERROR)}, expected: { autoOpenLinks: false }, slot: 'autoOpenLinks' } })`, context);
    assert.equal(receipt.settingsWrite.status, 'failed');
    assert.equal(receipt.settingsWrite.detail, SAVE_ERROR);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
