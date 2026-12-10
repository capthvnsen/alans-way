const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDesktopApproval } = require('../src/desktop-approval.cjs');
const { computerRoutes } = require('./computer-routes-fixture.cjs');
const { calls, context } = require('../src/call-budget.cjs');

function gate(answers, trusted = () => false) {
  const asked = [];
  const approval = createDesktopApproval({
    trusted,
    ask: async (name, botId, signal) => { asked.push({ name, botId, signal }); return answers.shift(); },
  });
  return { approval, asked };
}

test('an untrusted agent is asked once, then keeps its grant until idle for 30 minutes', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const { approval, asked } = gate([true, true]);
  assert.equal(await approval.check('grok', 'Grok Bot'), null);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].name, 'Grok Bot');
  assert.equal(asked[0].botId, 'grok');
  assert.ok(asked[0].signal instanceof AbortSignal, 'the prompt can be closed when nobody answers');
  t.mock.timers.tick(29 * 60000);
  assert.equal(await approval.check('grok', 'Grok Bot'), null, 'use refreshes the grant');
  t.mock.timers.tick(29 * 60000);
  assert.equal(await approval.check('grok', 'Grok Bot'), null);
  assert.equal(asked.length, 1);
  t.mock.timers.tick(30 * 60000);
  assert.equal(await approval.check('grok', 'Grok Bot'), null);
  assert.equal(asked.length, 2, 'an idle grant expires and asks again');
});

test('unanswered prompts ask again; a denial holds for a minute without prompting', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const { approval, asked } = gate([null, undefined, false, true]);
  assert.deepEqual(await approval.check('grok', ''), { error: 'desktop_approval_required', name: 'grok' });
  assert.deepEqual(await approval.check('grok', 'Grok Bot'), { error: 'desktop_approval_required', name: 'Grok Bot' });
  assert.deepEqual(await approval.check('grok', 'Grok Bot'), { error: 'desktop_approval_denied', name: 'Grok Bot' });
  assert.equal(asked.length, 3);
  t.mock.timers.tick(59999);
  assert.deepEqual(await approval.check('grok', 'Grok Bot'), { error: 'desktop_approval_denied', name: 'Grok Bot' });
  assert.equal(asked.length, 3, 'retrying inside the minute does not prompt');
  t.mock.timers.tick(1);
  assert.equal(await approval.check('grok', 'Grok Bot'), null);
  assert.equal(asked.length, 4);
});

test('a failing prompt counts as unanswered instead of throwing', async () => {
  const approval = createDesktopApproval({ trusted: () => false, ask: async () => { throw new Error('no display'); } });
  assert.deepEqual(await approval.check('grok', 'Grok Bot'), { error: 'desktop_approval_required', name: 'Grok Bot' });
});

test('concurrent requests from one agent share one prompt', async () => {
  let answer;
  let asks = 0;
  const approval = createDesktopApproval({ trusted: () => false, ask: () => { asks++; return new Promise(resolve => { answer = resolve; }); } });
  const first = approval.check('grok', 'Grok Bot');
  const second = approval.check('grok', 'Grok Bot');
  await new Promise(resolve => setImmediate(resolve));
  answer(true);
  assert.deepEqual(await Promise.all([first, second]), [null, null]);
  assert.equal(asks, 1);
});

test('trusted agents and human input are never asked', async () => {
  const { approval, asked } = gate([], (id) => id === 'hermes');
  assert.equal(await approval.check('hermes', 'Hermes'), null);
  assert.equal(await approval.check('', ''), null);
  assert.equal(asked.length, 0);
});

test('launch, menu and action ask before the lease and the driver; reads do not ask', async () => {
  const { approval, asked } = gate([false, true]);
  const { request, seen } = computerRoutes({}, { approval });
  assert.deepEqual(await request('/v1/computer/7/action', 'grok', 'POST'), { status: 403, body: { error: 'desktop_approval_denied', name: 'grok' } });
  assert.deepEqual(await request('/v1/computer/launch', 'grok', 'POST'), { status: 403, body: { error: 'desktop_approval_denied', name: 'grok' } });
  assert.deepEqual(seen, [], 'a refused request never reaches the driver');
  assert.equal((await request('/v1/computer/7/action', 'a', 'POST')).status, 200, 'a refusal takes no lease');
  for (const endpoint of ['apps', '7/snapshot', '7/screenshot'])
    assert.equal((await request(`/v1/computer/${endpoint}`, 'grok')).status, 200);
  assert.equal((await request('/v1/computer/7/menu', 'grok')).status, 403, 'a menu read holds the lease, so it needs the same OK');
  assert.equal(asked.length, 2, 'the denial held for launch and menu, agent a was asked; reads were not');
});

test('computer routes reject missing or oversized bot IDs before approval or driver access', async () => {
  const { approval, asked } = gate([]);
  const { request, seen } = computerRoutes({}, { approval });
  for (const botId of ['', 'x'.repeat(101)]) {
    for (const [endpoint, method] of [['launch', 'POST'], ['7/action', 'POST'], ['apps', 'GET'], ['7/snapshot', 'GET'], ['7/screenshot', 'GET'], ['7/menu', 'GET']]) {
      assert.equal((await request(`/v1/computer/${endpoint}`, botId, method)).status, 400);
    }
  }
  assert.deepEqual(asked, []);
  assert.deepEqual(seen, []);
});

test('the agent display name comes from the app, else the connector header', async () => {
  const { approval, asked } = gate([true, true, true]);
  const { request } = computerRoutes({}, { approval });
  await request('/v1/computer/7/action', 'grok', 'POST', { 'x-hermes-bot-name': encodeURIComponent('Grok Bot') });
  await request('/v1/computer/7/action', 'odd', 'POST', { 'x-hermes-bot-name': '%E0%A4%A' });
  await request('/v1/computer/7/action', 'bidi', 'POST', { 'x-hermes-bot-name': encodeURIComponent('Evil\u202Esremreh\u0007 Bot') });
  assert.deepEqual(asked.map(item => item.name), ['Grok Bot', 'odd', 'Evilsremreh Bot']);
});


test('credential rotation requires a new Allow and revocation during a prompt blocks input', async () => {
  const { approval, asked } = gate([true, false]);
  assert.equal(await approval.check('grok', 'Grok', { generation: 'first' }), null);
  assert.equal((await approval.check('grok', 'Grok', { generation: 'rotated' })).error, 'desktop_approval_denied');
  assert.equal(asked.length, 2);
  let finish, valid = true;
  const pending = createDesktopApproval({ trusted: () => false, ask: () => new Promise(resolve => { finish = resolve; }) });
  const request = pending.check('grok', 'Grok', { generation: 'first', valid: () => valid });
  await new Promise(resolve => setImmediate(resolve));
  valid = false; finish(true);
  assert.equal((await request).error, 'credential_revoked');
  assert.equal((await pending.check('grok', 'Grok', { generation: 'first', valid: () => valid })).error, 'credential_revoked');
});


test('extracted broker routes reject a revoked principal before the driver', async () => {
  const { approval } = gate([true]);
  const { request, seen } = computerRoutes({}, { approval, identityFor: () => ({ generation: 'revoked', valid: () => false }) });
  assert.equal((await request('/v1/computer/7/action', 'grok', 'POST')).body.error, 'credential_revoked');
  assert.deepEqual(seen, []);
});

const withBudget = (ms, work) => calls.run(context(ms, undefined), work);
const closed = (signal) => new Promise(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }));

test('the prompt wait stops at the caller\'s deadline, closes the prompt and says it timed out', async () => {
  const signals = [];
  const approval = createDesktopApproval({ trusted: () => false, ask: (name, botId, signal) => { signals.push(signal); return closed(signal); } });
  const started = Date.now();
  assert.deepEqual(await withBudget(60, () => approval.check('grok', 'Grok Bot')), { error: 'desktop_approval_timeout', name: 'Grok Bot' });
  assert.ok(Date.now() - started < 1000, 'did not wait the 40 s');
  assert.equal(signals[0].aborted, true, 'the dialog is closed');
  assert.deepEqual(await withBudget(0, () => approval.check('grok', 'Grok Bot')), { error: 'desktop_approval_timeout', name: 'Grok Bot' });
  assert.equal(signals.length, 1, 'a call with no time left opens no prompt');
  const answered = createDesktopApproval({ trusted: () => false, ask: async () => true });
  assert.equal(await withBudget(1000, () => answered.check('grok', 'Grok Bot')), null, 'an answer inside the budget still counts');
});

test('a shared prompt stays open until the last waiter has given up', async () => {
  let signal;
  const approval = createDesktopApproval({ trusted: () => false, ask: (name, botId, given) => { signal = given; return closed(given); } });
  const short = withBudget(30, () => approval.check('grok', 'Grok Bot'));
  const long = withBudget(300, () => approval.check('grok', 'Grok Bot'));
  assert.equal((await short).error, 'desktop_approval_timeout');
  assert.equal(signal.aborted, false, 'the longer call is still waiting');
  assert.equal((await long).error, 'desktop_approval_timeout');
  assert.equal(signal.aborted, true);
});

test('the route answers a timed-out approval with 403 and never reaches the driver or the lease', async () => {
  const approval = createDesktopApproval({ trusted: () => false, ask: (name, botId, signal) => closed(signal) });
  const { request, seen } = computerRoutes({}, { approval });
  assert.deepEqual(await request('/v1/computer/7/action', 'grok', 'POST', { 'x-alans-way-remaining-ms': '40' }), { status: 403, body: { error: 'desktop_approval_timeout', name: 'grok' } });
  assert.deepEqual(seen, []);
});
