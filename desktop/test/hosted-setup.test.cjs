'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { HOSTED_SETUP_ENABLED } = require('../src/hosted-setup.cjs');

const source = fs.readFileSync(path.join(__dirname, '../src/main.cjs'), 'utf8');

test('the release switch turns hosted setup off', () => {
  assert.equal(HOSTED_SETUP_ENABLED, false);
});

// Run the shipped claimWithToken with fixture-only dependencies. No network,
// secure storage or window is available; the claim POST must never happen.
function claimFixture({ hostedSetupEnabled, session = '' } = {}) {
  const prefs = { cloud: {} };
  const events = [];
  const context = vm.createContext({
    HOSTED_SETUP_ENABLED: hostedSetupEnabled,
    prefs,
    cloudError: '',
    cloudSession: () => session,
    startCloudOnboarding: () => events.push('onboarding'),
    savePreferences: () => events.push('save'),
    savePreferencesSoon: () => events.push('saveSoon'),
    buildMenu: () => events.push('menu'),
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: value => ({ toString: () => `enc:${value}` }),
    },
    cloudClaim: {
      apiBase: () => 'https://cloud.example',
      ensureInstallId: () => 'fixture-install',
      claim: async () => { events.push('claim-post'); return { session: 'fixture-session', expiresAt: 1 }; },
    },
  });
  vm.runInContext(`${source.slice(source.indexOf('async function claimWithToken('), source.indexOf('\nfunction registerIpc('))}\nclaimWithToken;`, context);
  return { prefs, events, context, run: token => context.claimWithToken(token) };
}

test('with the switch off a new claim token is never consumed and no session is stored', async () => {
  const f = claimFixture({ hostedSetupEnabled: false });
  await f.run('fixture-token');
  assert.deepEqual(f.events, ['onboarding'], 'the claim POST and any session write must not happen');
  assert.equal(f.prefs.cloud.sessionEnc, undefined);
  assert.match(f.context.cloudError, /not supported by this release/);
});

test('with the switch off an existing hosted session still resumes its wizard', async () => {
  const f = claimFixture({ hostedSetupEnabled: false, session: 'fixture-session' });
  f.prefs.cloud = { sessionEnc: 'fixture', step: 'connect' };
  await f.run('fixture-token');
  assert.deepEqual(f.events, ['onboarding'], 'a stored session resumes without consuming the token');
  assert.equal(f.context.cloudError, '');
});

test('with the switch off an existing completed hosted setup ignores a stale token', async () => {
  const f = claimFixture({ hostedSetupEnabled: false, session: 'fixture-session' });
  f.prefs.cloud = { sessionEnc: 'fixture', step: 'done' };
  await f.run('fixture-token');
  assert.deepEqual(f.events, [], 'a completed setup neither resumes nor consumes the token');
});

test('with the switch on a new claim token is consumed exactly as before', async () => {
  const f = claimFixture({ hostedSetupEnabled: true });
  await f.run('fixture-token');
  assert.ok(f.events.includes('claim-post'));
  assert.equal(f.prefs.cloud.sessionEnc, 'enc:fixture-session');
  assert.equal(f.prefs.cloud.step, 'cloud-wait');
});
