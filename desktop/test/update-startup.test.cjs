'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../src/main.cjs'), 'utf8');

function startWithSnooze(snoozedUntil) {
  const start = source.indexOf("let updateDriver = 'none';");
  const end = source.indexOf('\nfunction cloudSession()', start);
  assert.ok(start >= 0 && end > start, 'update startup section exists');
  const prefs = { lastVersion: '0.21.14', releaseChannel: 'stable', updateSnoozedUntil: snoozedUntil };
  let saves = 0;
  const context = vm.createContext({
    app: { isPackaged: false, getVersion: () => '0.21.14' }, prefs, update: {},
    process: { platform: 'linux', execPath: '/fixture/alans-way' }, path,
    macUpdate: require('../src/mac-update.cjs'), releaseChannel: require('../src/release-channel.cjs'),
    mainLog: () => ({ write() {} }), savePreferences() {}, savePreferencesSoon() { saves++; }, broadcast() {},
    pendingUpdateDelivery: null, deliverPendingUpdateReport: async () => {}, saveUpdateReport() {},
    checkVersionsWhenIdle() {}, VERSIONS_EVERY_MS: 1800000, setInterval() {}, logError() {},
  });
  vm.runInContext(source.slice(start, end) + '\nstartUpdates();', context);
  return { prefs, saves };
}

test('startup keeps a future update snooze', () => {
  const snoozedUntil = Date.now() + 60 * 60 * 1000;
  const { prefs, saves } = startWithSnooze(snoozedUntil);
  assert.equal(prefs.updateSnoozedUntil, snoozedUntil);
  assert.equal(saves, 0);
});

test('startup clears only expired, malformed, or absurdly distant snoozes', () => {
  const now = Date.now();
  for (const snoozedUntil of [now - 1, now + 72 * 60 * 60 * 1000, 'tomorrow', NaN]) {
    const { prefs, saves } = startWithSnooze(snoozedUntil);
    assert.equal(prefs.updateSnoozedUntil, 0, String(snoozedUntil));
    assert.equal(saves, 1, String(snoozedUntil));
  }
});
