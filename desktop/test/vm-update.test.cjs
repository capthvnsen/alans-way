const { ip: fixtureTailnet, otherIp: fixtureTailnetOther } = require('./tailnet-fixture.cjs');
const { test } = require('node:test');
const { posixCommand } = require('../src/remote-shell.cjs');
const assert = require('node:assert/strict');
const {
  createVmUpdater, vmTargets, parseResultLine, shouldShowUpdatePopup, snoozeUntil,
  vmRetryState, vmCheckEntry, pruneVmUpdates, vmPhaseText, pluginStatusText, vmPluginLines,
  VM_TIMEOUT_MS, CHECK_TIMEOUT_MS, DOCTOR_TIMEOUT_MS, LOCAL_TARGET, plainText,
} = require('../src/vm-update.cjs');

const SCRIPTS = { 'vm-update.sh': '#!/bin/sh\n# fake posix payload\n', 'vm-update.ps1': '# fake windows payload\n' };
const readScript = (name) => {
  assert.ok(name in SCRIPTS, `unexpected bundled script ${name}`);
  return SCRIPTS[name];
};
const vm = (over = {}) => ({
  id: 'agent', label: 'VPS', sshHost: `user@${fixtureTailnet}`,
  scriptPath: '/home/user/.local/share/hermes-alans-way/app/desktop/scripts/vps-browser-host.cjs',
  sudo: false, ...over,
});
const okLine = (extra = {}) => `${JSON.stringify({ ok: true, version: '0.3.2', restarted: true, error: '', ...extra })}\n`;

test('a verbose local update retains its final JSON result after the output cap', { skip: process.platform === 'win32' }, async () => {
  const updater = createVmUpdater({ readScript: () => `printf '%0500000d\\n' 0\nprintf '%s\\n' '${okLine().trim()}'\n` });
  const result = await updater.updateVm(LOCAL_TARGET, 'v0.3.2');
  assert.equal(result.ok, true, result.error);
  assert.equal(result.version, '0.3.2');
});

function fakeRun(respond) {
  const calls = [];
  const run = (bin, args, opts = {}) => {
    calls.push({ bin, args, opts });
    return Promise.resolve(typeof respond === 'function' ? respond({ bin, args, opts }) : respond);
  };
  return { calls, run };
}

test('vmTargets lists the saved agent machine once an ssh host exists', () => {
  const targets = vmTargets({ vpsBrowser: { sshHost: `u@${fixtureTailnet}`, brokerSshHost: `broker@${fixtureTailnet}`, scriptPath: '/x/h.cjs', sudo: true }, remotePlatform: 'mac' });
  assert.equal(targets.length, 1);
  assert.equal(targets[0].sshHost, `u@${fixtureTailnet}`);
  assert.equal(targets[0].label, 'Mac VM');
  assert.equal(vmTargets({}).length, 0);
  assert.equal(vmTargets({ vpsBrowser: {} }).length, 0);
  assert.equal(vmTargets(undefined).length, 0);
});

test('non-release tags are refused before ssh is ever spawned', async () => {
  const { calls, run } = fakeRun({ code: 0, out: '', err: '' });
  const updater = createVmUpdater({ run, readScript });
  for (const tag of ['latest', 'v1.2', 'v1.2.3-rc.1', 'v1.2.3;id', 'v1.2.3$(id)', '../../x', '']) {
    const result = await updater.updateVm(vm(), tag);
    assert.equal(result.ok, false, tag);
  }
  assert.equal(calls.length, 0);
});

test('invalid saved ssh addresses are refused before ssh is spawned', async () => {
  for (const sshHost of ['host;id', 'host$(id)', '-oProxyCommand=x', 'user@host;id', 'a b', 'u@h`id`']) {
    const { calls, run } = fakeRun({ code: 0, out: '', err: '' });
    const updater = createVmUpdater({ run, readScript });
    const result = await updater.updateVm(vm({ sshHost }), 'v0.3.2');
    assert.equal(result.ok, false, sshHost);
    assert.equal(calls.length, 0, sshHost);
  }
});

test('the bundled POSIX script is piped over ssh stdin with the tag as its only argument', async () => {
  const { calls, run } = fakeRun({ code: 0, out: `vm-update: checkout pinned\n${okLine()}`, err: '' });
  const updater = createVmUpdater({ run, readScript });
  const result = await updater.updateVm(vm(), 'v0.3.2');
  assert.equal(result.ok, true);
  assert.equal(result.version, '0.3.2');
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.bin, 'ssh');
  assert.deepEqual(call.args.slice(0, -2), [...require('../src/tailnet.cjs').SSH_OPTIONS, '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'StrictHostKeyChecking=yes']);
  assert.equal(call.args.at(-2), `user@${fixtureTailnet}`);
  assert.match(call.args.at(-1), /sh -s -- v0\.3\.2/);
  assert.match(call.args.at(-1), /timeout \d+ sh -s/, 'a remote-side cap bounds a run whose ssh dies');
  assert.equal(call.opts.input, posixCommand(SCRIPTS['vm-update.sh']));
  assert.equal(call.opts.timeoutMs, VM_TIMEOUT_MS);
});

test('a Windows drive scriptPath selects the PowerShell twin and carries the tag in its environment', async () => {
  const { calls, run } = fakeRun({ code: 0, out: okLine(), err: '' });
  const updater = createVmUpdater({ run, readScript });
  const result = await updater.updateVm(vm({ scriptPath: 'C:\\Users\\a b\\app\\desktop\\scripts\\vps-browser-host.cjs' }), 'v0.3.2');
  assert.equal(result.ok, true);
  assert.equal(calls[0].opts.input, SCRIPTS['vm-update.ps1']);
  assert.match(calls[0].args.at(-1), /powershell/);
  assert.match(calls[0].args.at(-1), /ALANS_WAY_VM_TAG=v0\.3\.2/);
});

test('a guest without a saved scriptPath is probed for its platform once', async () => {
  const { calls, run } = fakeRun(({ args }) => args.at(-1) === 'node -p process.platform'
    ? { code: 0, out: 'win32\n', err: '' }
    : { code: 0, out: okLine(), err: '' });
  const updater = createVmUpdater({ run, readScript });
  await updater.updateVm(vm({ scriptPath: '' }), 'v0.3.2');
  assert.equal(calls[0].args.at(-1), 'node -p process.platform');
  assert.equal(calls[1].opts.input, SCRIPTS['vm-update.ps1']);
});

test('every saved VM updates in parallel under one timeout cap, before the app update runs', async () => {
  const order = [];
  const gates = {};
  const run = (bin, args, opts = {}) => new Promise((resolve) => {
    const host = args.at(-2);
    gates[host] = { opts, resolve };
    order.push(`start:${host}`);
  });
  const updater = createVmUpdater({ run, readScript });
  const targets = [vm({ id: 'a', sshHost: `user@${fixtureTailnet}` }), vm({ id: 'b', sshHost: `user@${fixtureTailnetOther}` })];
  const done = updater.updateAppAndVms({
    tag: 'v0.3.2', targets,
    applyAppUpdate: async () => { order.push('app'); return 'relaunch'; },
  });
  for (const deadline = Date.now() + 5000; !(order.includes(`start:user@${fixtureTailnet}`) && order.includes(`start:user@${fixtureTailnetOther}`));) {
    assert.ok(Date.now() < deadline, 'the VM updates never fanned out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.deepEqual([...order].sort(), [`start:user@${fixtureTailnet}`, `start:user@${fixtureTailnetOther}`]);
  assert.equal(gates[`user@${fixtureTailnet}`].opts.timeoutMs, VM_TIMEOUT_MS);
  assert.equal(gates[`user@${fixtureTailnetOther}`].opts.timeoutMs, VM_TIMEOUT_MS);
  gates[`user@${fixtureTailnet}`].resolve({ code: 0, out: okLine(), err: '' });
  gates[`user@${fixtureTailnetOther}`].resolve({ code: 0, out: JSON.stringify({ ok: false, version: '0.3.1', error: 'disk full' }), err: '' });
  const result = await done;
  assert.equal(order.at(-1), 'app', 'the app update still runs after a VM failure');
  assert.equal(result.app, 'relaunch');
  assert.equal(result.vms.find((v) => v.id === 'a').ok, true);
  assert.equal(result.vms.find((v) => v.id === 'b').ok, false);
  assert.match(result.vms.find((v) => v.id === 'b').error, /disk full/);
});

test('a single-VM result carries the target id and label the retry record keys on', async () => {
  // noteVmResult in main.cjs records under result.id; a bare updateVm result
  // without it lands under the literal key "undefined" and the retry banner
  // keeps showing the old version after a successful retry.
  const ok = await createVmUpdater({ run: fakeRun({ code: 0, out: okLine(), err: '' }).run, readScript })
    .updateVm(vm({ label: 'Mac VM' }), 'v0.3.2');
  assert.equal(ok.id, 'agent');
  assert.equal(ok.label, 'Mac VM');
  const failed = await createVmUpdater({ run: fakeRun({ code: 0, out: JSON.stringify({ ok: false, version: '0.3.1', error: 'disk full' }), err: '' }).run, readScript })
    .updateVm(vm(), 'v0.3.2');
  assert.equal(failed.id, 'agent');
  assert.equal(failed.label, 'VPS');
  const thrown = await createVmUpdater({ run: () => Promise.reject(new Error('spawn failed')), readScript })
    .updateVm(vm(), 'v0.3.2');
  assert.equal(thrown.id, 'agent');
  assert.equal(thrown.state, 'failed');
});

test('a VM that stays busy is skipped with a retry reason', async () => {
  const { run } = fakeRun({ code: 0, out: JSON.stringify({ ok: false, version: '0.3.1', restarted: false, error: 'busy' }), err: '' });
  const updater = createVmUpdater({ run, readScript });
  const result = await updater.updateVm(vm(), 'v0.3.2');
  assert.equal(result.ok, false);
  assert.equal(result.state, 'busy');
  assert.match(result.error, /busy/i);
});

test('ssh-level failures become per-VM errors, never a throw', async () => {
  const { run } = fakeRun({ code: 255, out: '', err: `ssh: connect to host ${fixtureTailnet} port 22: timed out` });
  const updater = createVmUpdater({ run, readScript });
  const result = await updater.updateVm(vm(), 'v0.3.2');
  assert.equal(result.ok, false);
  assert.equal(result.state, 'failed');
  assert.match(result.error, /timed out/);
});

test('guest messages keep ordinary punctuation and credential-free scp remotes readable', async () => {
  for (const text of ['Update now?', '#123', 'git@github.com:team/repo', 'name@', 'Review #123', 'user@host:repo']) {
    for (const mode of ['json', 'stderr', 'throw']) {
      const run = () => {
        if (mode === 'throw') throw new Error(text);
        return mode === 'stderr' ? { code: 255, out: '', err: text }
          : { code: 0, out: JSON.stringify({ ok: false, error: text }), err: '' };
      };
      const result = await createVmUpdater({ run, readScript }).updateVm(vm(), 'v0.3.2');
      assert.equal(result.error, (mode === 'stderr' ? 'Could not reach the VM over SSH. ' : '') + text, `${mode}: ${text}`);
    }
  }
});

test('guest URL remnants still lose credentials and query or fragment tails', async (t) => {
  for (const text of [
    'SYNTHETICuser:SYNTHETICpass@host', 'SYNTHETICtoken@host.tld',
    'SYNTHETICuser:SYNTHETICpass@host:repo', 'SYNTHETICtoken@[::1]:443/repo',
    'SYNTHETICtoken@host/repo?opaque=SYNTHETICquery#SYNTHETICfragment',
    'host.tld?opaque=SYNTHETICquery', 'host.tld#SYNTHETICfragment',
    'localhost?opaque=SYNTHETICquery', '/repo?opaque=SYNTHETICquery',
    'SYNTHETICtoken@host?opaque=SYNTHETICquery',
    'oauth2:SYNTHETICpass@', 'see #SYNTHETICname=abc', '?k=SYNTHETICquery',
  ]) {
    await t.test(text, async () => {
      const { run } = fakeRun({ code: 0, out: JSON.stringify({ ok: true, findings: [{ fix: text }] }), err: '' });
      const result = await createVmUpdater({ run, readScript }).doctorVm(vm());
      assert.doesNotMatch(result.findings[0].fix, /SYNTHETIC/, text);
      assert.match(result.findings[0].fix, /\[redacted\]/, text);
    });
  }
});

test('the result line is the last JSON object line of script output', () => {
  assert.deepEqual(parseResultLine('noise\n{"ok":true,"version":"0.3.2"}\n'), { ok: true, version: '0.3.2' });
  assert.deepEqual(parseResultLine('{"ok":true}\ntrailing log'), { ok: true });
  assert.equal(parseResultLine('no json here'), null);
  assert.equal(parseResultLine(''), null);
});

test('checkVm asks the guest for checkout and live versions under a short cap', async () => {
  const { calls, run } = fakeRun({ code: 0, out: 'vm-update: found checkout\n{"ok":true,"version":"0.3.1","hostVersion":"0.3.1","busy":false}', err: '' });
  const updater = createVmUpdater({ run, readScript });
  const result = await updater.checkVm(vm());
  assert.equal(result.ok, true);
  assert.equal(result.version, '0.3.1');
  assert.equal(result.busy, false);
  assert.equal(calls[0].args.at(-1), 'sh -s -- --check');
  assert.equal(calls[0].opts.timeoutMs, CHECK_TIMEOUT_MS);
});

test('checkVm passes through the Hermes half for the bottom bar', async () => {
  const line = JSON.stringify({ ok: true, version: '', hostVersion: '', busy: false, hermesVersion: 'Hermes Agent v0.21.6 (x)',
    hermesCheck: '✓ Already up to date.', pluginVersion: '0.21.0', plugins: [{ name: 'alans-way-computer', profile: 'work', version: '0.7.0' }], gatewayRunning: false });
  const { run } = fakeRun({ code: 0, out: `${line}\n`, err: '' });
  const result = await createVmUpdater({ run, readScript }).checkVm(vm());
  assert.deepEqual([result.ok, result.hermesVersion, result.hermesCheck, result.pluginVersion, result.gatewayRunning],
    [true, 'Hermes Agent v0.21.6 (x)', '✓ Already up to date.', '0.21.0', false]);
  assert.deepEqual(result.plugins, [{ name: 'alans-way-computer', profile: 'work', version: '0.7.0' }]);
  const { run: older } = fakeRun({ code: 0, out: '{"ok":true,"version":"0.3.1","hostVersion":"0.3.1","busy":false}\n', err: '' });
  assert.equal((await createVmUpdater({ run: older, readScript }).checkVm(vm())).gatewayRunning, null, 'an older guest script reports no gateway verdict');
});

test('a local Hermes runs the same script through this machine\'s shell, never ssh', async () => {
  const { calls, run } = fakeRun({ code: 0, out: okLine({ plugins: [] }), err: '' });
  const updater = createVmUpdater({ run, readScript });
  await updater.checkVm(LOCAL_TARGET);
  await updater.updatePluginsVm(LOCAL_TARGET);
  assert.ok(calls.every((call) => call.bin !== 'ssh'), 'no ssh for a local target');
  if (process.platform === 'win32') {
    assert.match(calls[0].args.at(-1), /^"cmd \/d \/c "set ALANS_WAY_VM_CHECK=1&& powershell/);
    assert.equal(calls[0].opts.verbatim, true);
  } else {
    assert.deepEqual([calls[0].bin, ...calls[0].args], ['/bin/sh', '-c', 'sh -s -- --check']);
    assert.match(calls[1].args.at(-1), /sh -s -- --plugins/);
  }
});

test('updatePluginsVm runs only the plugin phase: --plugins on POSIX, ALANS_WAY_VM_PLUGINS on Windows', async () => {
  const plugins = [{ profile: 'default', name: 'alans-way', before: '0.21.0', after: '0.21.1', status: 'updated' }];
  const { calls, run } = fakeRun({ code: 0, out: okLine({ version: '', plugins, gatewayRestarted: true }), err: '' });
  const updater = createVmUpdater({ run, readScript });
  const result = await updater.updatePluginsVm(vm());
  assert.equal(result.ok, true);
  assert.deepEqual(result.plugins, plugins);
  assert.match(calls[0].args.at(-1), /timeout \d+ sh -s -- --plugins;/, 'still under the remote cap');
  assert.doesNotMatch(calls[0].args.at(-1), /v\d+\.\d+\.\d+/, 'no tag rides along');
  await updater.updatePluginsVm(vm({ scriptPath: 'C:\\app\\desktop\\scripts\\vps-browser-host.cjs' }));
  assert.match(calls[1].args.at(-1), /set ALANS_WAY_VM_PLUGINS=1&& powershell/);
});

test('script variables ride ahead of the piped script as plain text only', async () => {
  const SCRIPTS_H = { 'hermes-update.sh': 'echo payload\n', 'hermes-update.ps1': 'Write-Output payload\n' };
  const { calls, run } = fakeRun({ code: 0, out: '{"ok":true,"version":"0.21.7","updated":true,"messaged":false,"messages":[]}\n', err: '' });
  const updater = createVmUpdater({ run, readScript: (name) => SCRIPTS_H[name] });
  await updater.hermesUpdateVm(vm(), { quiet: true });
  assert.equal(calls[0].opts.input, "ALANS_WAY_HERMES_QUIET='1'\n" + posixCommand("echo payload\n"));
  await updater.hermesUpdateVm(vm(), { report: "Done: it's $(rm -rf ~) `x` \"q\" & ok" });
  assert.equal(calls[1].opts.input, "ALANS_WAY_HERMES_REPORT='Done: its (rm -rf ) x q  ok'\n" + posixCommand("echo payload\n"));
  await updater.hermesUpdateVm(vm({ scriptPath: 'C:\\a\\vps-browser-host.cjs' }), { report: 'All good.' });
  assert.equal(calls[2].opts.input, "$env:ALANS_WAY_HERMES_REPORT = 'All good.'\nWrite-Output payload\n");
  await updater.hermesUpdateVm(vm());
  assert.equal(calls[3].opts.input, posixCommand('echo payload\n'), 'the Settings button uses the same PATH prelude');
  assert.equal(plainText("a'b\"c$d`e;f\ng"), 'abcde;fg');
});

test('the retry banner shows while a saved VM lags the app or failed, and clears once it matches', () => {
  const targets = [{ id: 'agent' }];
  assert.deepEqual(vmRetryState('0.3.2', { agent: { version: '0.3.1', failed: '' } }, targets), { show: true, version: '0.3.1', failed: '' });
  assert.deepEqual(vmRetryState('0.3.2', { agent: { version: '', failed: 'disk full' } }, targets), { show: true, version: '', failed: 'disk full' });
  assert.equal(vmRetryState('0.3.2', { agent: { version: '0.3.2' } }, targets).show, false);
  assert.equal(vmRetryState('0.3.2', {}, targets).show, false);
  assert.equal(vmRetryState('0.3.2', undefined, targets).show, false);
  assert.equal(vmRetryState('0.3.2', { agent: { version: '0.4.0' } }, targets).show, false);
});

test('the retry banner compares a nightly app by its stable base version', () => {
  const targets = [{ id: 'agent' }];
  const nightly = '0.21.16-nightly.20261201';
  assert.equal(vmRetryState(nightly, { agent: { version: '0.21.15' } }, targets).show, true);
  assert.equal(vmRetryState(nightly, { agent: { version: '0.21.16' } }, targets).show, false);
  assert.equal(vmRetryState(nightly, { agent: { version: '0.21.17' } }, targets).show, false);
  assert.equal(vmRetryState('0.21.15', { agent: { version: '0.21.14' } }, targets).show, true);
  assert.equal(vmRetryState('0.21.15', { agent: { version: '0.21.16' } }, targets).show, false);
});

test('the retry banner ignores a VM whose address was removed', () => {
  const stale = { agent: { version: '0.3.1', failed: 'disk full' } };
  assert.equal(vmRetryState('0.3.2', stale, []).show, false);
  assert.equal(vmRetryState('0.3.2', stale, undefined).show, false);
  assert.equal(vmRetryState('0.3.2', stale, [{ id: 'other' }]).show, false);
  assert.equal(vmRetryState('0.3.2', stale, [{ id: 'agent' }]).show, true);
});

test('a stale version check never overwrites a fresher recorded result', () => {
  assert.equal(vmCheckEntry({ version: '0.3.2', failed: '' }, { version: '0.3.1' }), null);
  assert.equal(vmCheckEntry({ version: '0.3.2', failed: 'busy' }, { version: '0.3.1' }), null);
  assert.equal(vmCheckEntry({ version: '0.3.1' }, { version: '' }), null);
  assert.equal(vmCheckEntry({ version: '0.3.1', failed: '' }, { version: 'v0.3.3-rc.1' }), null);
  assert.equal(vmCheckEntry(undefined, { version: 'not-a-version' }), null);
  assert.deepEqual(vmCheckEntry({ version: '0.3.1' }, { version: '0.3.2' }), { version: '0.3.2', failed: '' });
  assert.deepEqual(vmCheckEntry(undefined, { version: '0.3.1' }), { version: '0.3.1', failed: '' });
  assert.deepEqual(vmCheckEntry({ failed: 'disk full' }, { hostVersion: '0.3.1' }), { version: '0.3.1', failed: '' });
});

test('a successful check clears a stale failure once the version is confirmed', () => {
  // A run that failed mid-update leaves {version, failed}; the next check that
  // sees the same version proves the VM answered, so the failure is stale.
  assert.deepEqual(vmCheckEntry({ version: '0.3.1', failed: 'disk full' }, { version: '0.3.1' }),
    { version: '0.3.1', failed: '' });
  assert.equal(vmCheckEntry({ version: '0.3.1', failed: '' }, { version: '0.3.1' }), null);
  assert.equal(vmCheckEntry({ version: '0.3.1', failed: 'disk full' }, { version: '' }), null);
});

test('pruneVmUpdates drops records whose id is not a saved VM', () => {
  const targets = [{ id: 'agent' }];
  const vms = { agent: { version: '0.3.3', failed: '' }, undefined: { version: '', failed: 'gone' }, old: { version: '0.2.0' } };
  assert.deepEqual(pruneVmUpdates(vms, targets), { agent: { version: '0.3.3', failed: '' } });
  assert.deepEqual(pruneVmUpdates(vms, []), {});
  assert.deepEqual(pruneVmUpdates(undefined, targets), {});
  assert.deepEqual(pruneVmUpdates({ agent: { version: '0.3.3' } }, targets), { agent: { version: '0.3.3' } });
});

test('the update popup shows only for an available, unsnoozed, idle update', () => {
  const now = 1000000;
  assert.equal(shouldShowUpdatePopup({ available: '0.3.2', snoozedUntil: 0, now }), true);
  assert.equal(shouldShowUpdatePopup({ available: '0.3.2', snoozedUntil: now + 1, now }), false);
  assert.equal(shouldShowUpdatePopup({ available: '', snoozedUntil: 0, now }), false);
  assert.equal(shouldShowUpdatePopup({ available: '0.3.2', snoozedUntil: 0, now, busy: true }), false);
});

test('Later snoozes for twenty four hours', () => {
  assert.equal(snoozeUntil(1000), 1000 + 24 * 60 * 60 * 1000);
});

// --- plugin phase -----------------------------------------------------------

test('plugin results and the gateway restart flag ride along on the VM result', async () => {
  const plugins = [
    { profile: 'default', name: 'alans-way', before: '0.6.1', after: '0.6.2', status: 'updated', repoRef: 'v0.6.2' },
    { profile: 'alpha', name: 'alans-way', before: '0.5.0', after: '0.5.0', status: 'needs_approval' },
  ];
  const { run } = fakeRun({ code: 0, out: okLine({ plugins, gatewayRestarted: true }), err: '' });
  const updater = createVmUpdater({ run, readScript });
  const result = await updater.updateVm(vm(), 'v0.3.2');
  assert.equal(result.ok, true);
  assert.deepEqual(result.plugins, plugins);
  assert.equal(result.gatewayRestarted, true);
});

test('an older guest script without plugin support still parses', async () => {
  const { run } = fakeRun({ code: 0, out: okLine(), err: '' });
  const updater = createVmUpdater({ run, readScript });
  const result = await updater.updateVm(vm(), 'v0.3.2');
  assert.equal(result.ok, true);
  assert.deepEqual(result.plugins, []);
  assert.equal(result.gatewayRestarted, false);
});

test('a plugin failure never turns a VM result into a failure', async () => {
  const { run } = fakeRun({
    code: 0,
    out: okLine({ plugins: [{ profile: 'default', name: 'alans-way', before: '0.6.1', after: '0.6.1', status: 'failed', error: 'registry unreachable' }] }),
    err: '',
  });
  const updater = createVmUpdater({ run, readScript });
  const result = await updater.updateVm(vm(), 'v0.3.2');
  assert.equal(result.ok, true);
  assert.equal(result.state, 'ok');
  assert.equal(result.plugins[0].status, 'failed');
});

test('guest progress lines stream back through onProgress', async () => {
  const { run } = fakeRun((call) => {
    call.opts.onStdout('vm-update: checkout pinned at v0.3.2\nvm-update: updating Hermes plugins\nvm-update: restarting the');
    call.opts.onStdout(' agent gateway\n');
    return { code: 0, out: okLine(), err: '' };
  });
  const seen = [];
  const updater = createVmUpdater({ run, readScript });
  await updater.updateVm(vm(), 'v0.3.2', (id, text) => seen.push(`${id}:${text}`));
  assert.deepEqual(seen, ['agent:Updating agent plugins…', 'agent:Restarting your agent…']);
});

test('vmPhaseText translates script progress into UI text', () => {
  assert.equal(vmPhaseText('restarting the agent gateway'), 'Restarting your agent…');
  assert.equal(vmPhaseText('updating Hermes plugins'), 'Updating agent plugins…');
  assert.equal(vmPhaseText('checkout pinned at v0.3.2'), '');
  assert.equal(vmPhaseText(''), '');
});

test('pluginStatusText covers every per-plugin UI state', () => {
  const p = { profile: 'default', name: 'alans-way', before: '0.6.1', after: '0.6.2' };
  assert.equal(pluginStatusText({ ...p, status: 'updated' }), 'Plugin updated (v0.6.1 to v0.6.2)');
  assert.equal(pluginStatusText({ ...p, status: 'updated' }, { qualified: true }), 'Plugin alans-way updated (v0.6.1 to v0.6.2)');
  assert.equal(pluginStatusText({ ...p, status: 'current' }), 'Plugin is current');
  assert.equal(
    pluginStatusText({ ...p, status: 'needs_approval' }),
    'Plugin update needs your approval. On your VM run: hermes plugins update alans-way');
  assert.equal(
    pluginStatusText({ ...p, profile: 'alpha', status: 'needs_approval' }),
    'Plugin update needs your approval. On your VM run: hermes -p alpha plugins update alans-way');
  assert.equal(pluginStatusText({ ...p, status: 'failed', error: 'registry unreachable' }), 'Plugin update failed: registry unreachable');
  assert.equal(pluginStatusText({ ...p, status: 'skipped', error: 'local changes' }), 'Plugin update skipped: local changes');
});

test('vmPluginLines prefixes entries when a VM reports more than one and warns on a missed restart', () => {
  const lines = vmPluginLines({
    gatewayRestarted: false,
    plugins: [
      { profile: 'default', name: 'alans-way', before: '0.6.1', after: '0.6.2', status: 'updated' },
      { profile: 'alpha', name: 'alans-way', before: '0.5.0', after: '0.5.0', status: 'needs_approval' },
    ],
  });
  assert.equal(lines.length, 3);
  assert.match(lines[0].text, /alans-way updated/);
  assert.equal(lines[0].tone, 'ok');
  assert.equal(lines[1].tone, 'warn');
  assert.match(lines[1].text, /hermes -p alpha plugins update alans-way/);
  assert.match(lines[2].text, /hermes gateway restart/);
  assert.equal(lines[2].tone, 'warn');
  assert.equal(vmPluginLines({ gatewayRestarted: true, plugins: [{ status: 'current' }] }).length, 1);
  assert.equal(vmPluginLines({}).length, 0);
});

test('a missed gateway restart names the command the guest detected, not a fixed one', () => {
  const plugins = [{ profile: 'default', name: 'alans-way', status: 'updated' }];
  const lines = vmPluginLines({ plugins, gatewayRestarted: false, gatewayRestartCmd: 'supervisorctl restart gw-one' });
  assert.match(lines[1].text, /supervisorctl restart gw-one/);
  assert.doesNotMatch(lines[1].text, /hermes gateway restart/);
  assert.match(vmPluginLines({ plugins, gatewayRestarted: false })[1].text, /hermes gateway restart/);
});

test('doctorVm pipes the bundled script with --doctor under the doctor cap and returns its report', async () => {
  const report = { ok: true, version: '0.4.0', hostVersion: '0.4.0', pluginTag: 'v0.7.0', error: '', profiles: [] };
  const { calls, run } = fakeRun({ code: 0, out: `${JSON.stringify(report)}\n`, err: '' });
  const result = await createVmUpdater({ run, readScript }).doctorVm(vm());
  assert.deepEqual(result, report);
  assert.equal(calls[0].args.at(-1), 'sh -s -- --doctor');
  assert.equal(calls[0].opts.timeoutMs, DOCTOR_TIMEOUT_MS);
  assert.equal(calls[0].opts.input, posixCommand(SCRIPTS['vm-update.sh']));
});

test('doctorVm never runs against a Windows server', async () => {
  const { calls, run } = fakeRun({ code: 0, out: '', err: '' });
  const result = await createVmUpdater({ run, readScript }).doctorVm(vm({ scriptPath: 'C:/Users/you/app/vps-browser-host.cjs' }));
  assert.deepEqual(result, { ok: false, error: 'windows' });
  assert.equal(calls.length, 0);
});

test('doctorVm turns an unreachable server into an error result', async () => {
  const { run } = fakeRun({ code: 255, out: '', err: `ssh: connect to host ${fixtureTailnet} port 22: Connection refused` });
  const result = await createVmUpdater({ run, readScript }).doctorVm(vm());
  assert.deepEqual(result, { ok: false, error: `The server check stopped without a report: ssh: connect to host ${fixtureTailnet} port 22: Connection refused` });
});

test('doctorVm says when the server check ran out of time or stopped without a report', async () => {
  const doctor = (res) => createVmUpdater({ run: fakeRun(res).run, readScript }).doctorVm(vm());
  assert.deepEqual(await doctor({ code: null, out: 'vm-update: still going\n', err: '' }), { ok: false, error: 'The server check ran out of time.' });
  assert.deepEqual(await doctor({ code: 0, out: 'first\nsecond\nthird\n', err: '' }),
    { ok: false, error: 'The server check stopped without a report: second third' });
  assert.deepEqual(await doctor({ code: 1, out: 'progress\n', err: 'sh: node: not found\n' }),
    { ok: false, error: 'The server check stopped without a report: progress sh: node: not found' });
});

test('a guest that never answers is reported as a timeout, not as unreachable', async () => {
  const silent = fakeRun({ code: null, out: '', err: '' });
  const updater = createVmUpdater({ run: silent.run, readScript });
  const check = await updater.checkVm(vm());
  assert.match(check.error, /did not answer within 90 seconds/);
  const update = await updater.updateVm(vm(), 'v0.3.2');
  assert.equal(update.state, 'failed');
  assert.match(update.error, /did not answer within 300 seconds/);
  assert.equal(silent.calls.length, 2, 'a timed out call is never repeated');
});

test('a read-only check retries one dropped connection, an update never does', async () => {
  const dropped = { code: 255, out: '', err: `ssh: connect to host ${fixtureTailnet} port 22: Connection reset` };
  const answer = { code: 0, out: '{"ok":true,"version":"0.3.1","hostVersion":"0.3.1","busy":false}', err: '' };
  const responses = [dropped, answer];
  const flaky = fakeRun(() => responses.shift());
  const slept = [];
  const updater = createVmUpdater({ run: flaky.run, readScript, sleep: async (ms) => { slept.push(ms); } });
  const check = await updater.checkVm(vm());
  assert.equal(check.ok, true);
  assert.equal(flaky.calls.length, 2);
  assert.equal(slept.length, 1);

  const down = fakeRun(dropped);
  const failed = await createVmUpdater({ run: down.run, readScript, sleep: async () => {} }).checkVm(vm());
  assert.equal(failed.ok, false);
  assert.match(failed.error, /Connection reset/);
  assert.equal(down.calls.length, 2, 'one retry, no more');

  const update = fakeRun(dropped);
  await createVmUpdater({ run: update.run, readScript, sleep: async () => {} }).updateVm(vm(), 'v0.3.2');
  assert.equal(update.calls.length, 1, 'an update may have started on the guest; it is not repeated');
});

test('a successful guest with no version never manufactures the requested host version', async () => {
  const { run } = fakeRun({ code: 0, out: JSON.stringify({ ok: true, restarted: true }), err: '' });
  const result = await createVmUpdater({ run, readScript }).updateVm(vm(), 'v0.21.5');
  assert.equal(result.version, '', 'the caller must be able to warn that the target is unverified');
});


test('same-version code reported applied still exposes a failed gateway restart', () => {
  const lines = vmPluginLines({ gatewayRestarted: false, plugins: [
    { name: 'alans-way', before: '0.7.0', after: '0.7.0', status: 'current', error: 'version unchanged or unverified: Plugin alans-way updated.' },
  ] });
  assert.equal(lines.at(-1).tone, 'warn');
  assert.match(lines.at(-1).text, /needs a restart/);
});
