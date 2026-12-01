// Windows PowerShell 5.1 parity: actual Git clones and installed manifests;
// Hermes and gateways are fixture-only. No guest or local installation is used.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const SCRIPT = path.join(__dirname, '../scripts/vm-update.ps1');
const dirs = [];
after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });
const e2e = { skip: process.platform !== 'win32' && 'requires Windows PowerShell 5.1' };
const root = process.env.SystemRoot || 'C:\\Windows';
const powershell = path.join(root, 'System32/WindowsPowerShell/v1.0/powershell.exe');
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
let gitBin, realGit;
before(() => {
  if (process.platform !== 'win32') return;
  realGit = execFileSync('where.exe', ['git.exe'], { encoding: 'utf8' }).trim().split(/\r?\n/)[0];
  gitBin = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-plugin-git-')); dirs.push(gitBin);
  // Substitute fetch transport only; config and get-url remain real Git
  // operations. Start-Process needs an executable rather than a .cmd file.
  const source = path.join(gitBin, 'fixture.cs');
  fs.writeFileSync(source, String.raw`
using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
class FixtureGit {
  static int Main(string[] args) {
    if (args.Contains("fetch")) {
      File.AppendAllText(Environment.GetEnvironmentVariable("FAKE_GIT_LOG"), "fetch\n");
      int i = Array.LastIndexOf(args, "origin");
      if (i < 0) return 1;
      args[i] = Environment.GetEnvironmentVariable("FAKE_GIT_REMOTE");
    }
    var start = new ProcessStartInfo(Environment.GetEnvironmentVariable("FAKE_GIT_EXE"));
    start.UseShellExecute = false;
    start.Arguments = String.Join(" ", args.Select(a => "\"" +
      Regex.Replace(Regex.Replace(a, @"(\\*)""", "$1$1\\\""), @"(\\+)$", "$1$1") + "\""));
    var p = Process.Start(start); p.WaitForExit(); return p.ExitCode;
  }
}`);
  const compile = path.join(gitBin, 'compile.ps1');
  fs.writeFileSync(compile, 'Add-Type -TypeDefinition (Get-Content $args[0] -Raw) -OutputAssembly $args[1] -OutputType ConsoleApplication\n');
  execFileSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', compile, source, path.join(gitBin, 'git.exe')], { timeout: 30000 });
});

for (const mode of ['multi-origin', 'multi-origin-reversed', 'duplicate-origin', 'empty-extra-origin', 'no-origin', 'rewritten-origin', 'push-only', 'clean', 'dirty', 'diverged', 'other-origin', 'dirty-at-tag', 'ahead', 'catalog']) {
  test(`Windows file source browser pin: ${mode}`, e2e, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-plugin-ps1-')); dirs.push(dir);
    const clone = path.join(dir, 'source clone'), remote = path.join(dir, 'remote.git');
    const bin = path.join(dir, 'bin'), home = path.join(dir, 'home'), state = path.join(dir, 'state');
    for (const d of [clone, bin, home, state]) fs.mkdirSync(d);
    execFileSync('git', ['init', '-q', '-b', 'main', clone]);
    git(clone, 'config', 'user.email', 'fixture@example.com'); git(clone, 'config', 'user.name', 'fixture');
    for (const version of ['0.3.1', '0.3.2', '0.3.3']) {
      for (const name of ['alans-way', 'alans-way-computer']) {
        fs.mkdirSync(path.join(clone, name), { recursive: true });
        fs.writeFileSync(path.join(clone, name, 'plugin.yaml'), `name: ${name}\nversion: "${version}"\n`);
      }
      git(clone, 'add', '.'); git(clone, 'commit', '-qm', version); git(clone, 'tag', `v${version}`);
    }
    execFileSync('git', ['clone', '-q', '--bare', clone, remote]);
    const origin = `https://github.com/${mode === 'other-origin' ? 'other' : 'capthvnsen'}/alans-way-agents.git`;
    git(clone, 'remote', 'add', 'origin', origin);
    const official = 'https://github.com/capthvnsen/alans-way-agents.git';
    const foreign = 'https://github.com/lookalike/alans-way-agents.git';
    if (mode === 'multi-origin') {
      git(clone, 'remote', 'set-url', 'origin', foreign);
      git(clone, 'config', '--add', 'remote.origin.url', official);
    }
    if (mode === 'multi-origin-reversed') git(clone, 'config', '--add', 'remote.origin.url', foreign);
    if (mode === 'duplicate-origin') git(clone, 'config', '--add', 'remote.origin.url', official);
    if (mode === 'empty-extra-origin') git(clone, 'config', '--add', 'remote.origin.url', '');
    if (mode === 'no-origin') git(clone, 'config', '--unset-all', 'remote.origin.url');
    if (mode === 'rewritten-origin') git(clone, 'config', `url.${foreign}.insteadOf`, official);
    if (mode === 'push-only') {
      git(clone, 'config', 'remote.origin.pushurl', foreign);
      git(clone, 'config', `url.${foreign}.pushInsteadOf`, official);
    }
    git(clone, 'checkout', '-q', mode === 'dirty-at-tag' ? 'v0.3.2' : mode === 'ahead' ? 'v0.3.3' : 'v0.3.1');
    if (mode.startsWith('dirty') || mode === 'diverged' || mode === 'catalog') fs.writeFileSync(path.join(clone, 'local.txt'), 'keep this');
    if (mode === 'diverged') { git(clone, 'add', '.'); git(clone, 'commit', '-qm', 'local commit'); }
    const head = git(clone, 'rev-parse', 'HEAD');
    if (mode === 'clean') git(clone, 'tag', '-d', 'v0.3.2'); // must fetch the target
    const profiles = [['default', 'alans-way'], ['work', 'alans-way-computer']];
    for (const [profile, name] of profiles) {
      const ph = profile === 'default' ? home : path.join(home, 'profiles', profile);
      fs.mkdirSync(path.join(ph, 'plugins', name), { recursive: true });
      fs.writeFileSync(path.join(ph, 'config.yaml'), 'fixture: true\n');
      fs.writeFileSync(path.join(ph, 'plugins', name, 'plugin.yaml'), `name: ${name}\nversion: "0.3.1"\n`);
      const meta = { source: `file://${clone.replace(/\\/g, '/')}#${name}`, revision: 'metadata-is-not-version', pinned: false };
      if (mode === 'catalog') meta.catalog = { pin: 'fixture-pin' };
      fs.writeFileSync(path.join(ph, 'plugins', '.install-metadata.json'), JSON.stringify({ [name]: meta }));
    }
    // The clean case is refused first, then re-copied after the existing drain.
    if (mode === 'clean') {
      fs.writeFileSync(path.join(state, 'running'), 'fixture');
      fs.writeFileSync(path.join(home, 'profiles/work/gateway.pid'), String(process.pid));
    }
    fs.writeFileSync(path.join(bin, 'hermes.cmd'), '@echo off\r\n"%FAKE_POWERSHELL%" -NoProfile -ExecutionPolicy Bypass -File "%FAKE_HERMES_SCRIPT%" %*\r\nexit /b %errorlevel%\r\n');
    const fake = path.join(bin, 'fake-hermes.ps1');
    fs.writeFileSync(fake, `
$a = @($args); $profile = 'default'
if ($a[0] -eq '-p') { $profile = $a[1]; $a = @($a | Select-Object -Skip 2) }
Add-Content "$env:FAKE_HERMES_STATE/log" "$profile $($a -join ' ')"
if ($a[0] -eq 'gateway') {
  if ($a[1] -eq 'stop' -and $a -contains '--help') { Write-Output '--all'; exit 0 }
  if ($a[1] -eq 'stop') { Remove-Item "$env:FAKE_HERMES_STATE/running" -ErrorAction SilentlyContinue }
  exit 0
}
if ($a[0] -eq 'plugins' -and $a[1] -eq 'update') {
  if (Test-Path "$env:FAKE_HERMES_STATE/running") { Write-Output 'Cannot update plugin files while the messaging gateway is running'; exit 1 }
  $ph = $env:HERMES_HOME
  if ($profile -ne 'default') { $ph = Join-Path $ph "profiles/$profile" }
  $name = $a[2]; $pd = Join-Path $ph 'plugins'
  $meta = (Get-Content "$pd/.install-metadata.json" -Raw | ConvertFrom-Json).$name
  if ($meta.catalog) { Write-Output 'already at catalog pin fixture-pin'; exit 0 }
  $source = ($meta.source -replace '^file://', '') -split '#'
  $tmp = Join-Path $env:FAKE_HERMES_STATE "$profile-$name"
  & git clone -q --no-local --depth 1 $source[0] $tmp
  if ($LASTEXITCODE -ne 0) { exit 1 }
  Copy-Item (Join-Path $tmp "$($source[1])/plugin.yaml") "$pd/$name/plugin.yaml" -Force
  Remove-Item $tmp -Recurse -Force
  Write-Output "Plugin $name updated."; exit 0
}
exit 2
`);
    const result = spawnSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT], {
      encoding: 'utf8', timeout: 120000,
      env: { ...process.env, PATH: `${bin};${gitBin};${process.env.PATH || process.env.Path}`, USERPROFILE: home, LOCALAPPDATA: home,
        FAKE_GIT_EXE: realGit, FAKE_GIT_REMOTE: remote, FAKE_GIT_LOG: path.join(state, 'git.log'),
        HERMES_HOME: home, FAKE_HERMES_STATE: state, FAKE_POWERSHELL: powershell, FAKE_HERMES_SCRIPT: fake,
        ALANS_WAY_DESKTOP_DIR: path.join(dir, 'missing'), ALANS_WAY_VM_DATA: path.join(dir, 'missing'),
        ALANS_WAY_VM_PLUGINS: '1', ALANS_WAY_VM_TAG: 'v0.3.2', ALANS_WAY_VM_BUDGET: '110' },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout.trim().split(/\r?\n/).filter((line) => line.startsWith('{')).at(-1));
    assert.equal(report.plugins.length, 2);
    if (['clean', 'push-only'].includes(mode)) {
      assert.equal(git(clone, 'rev-parse', 'HEAD'), git(clone, 'rev-parse', 'v0.3.2^{commit}'));
      for (const p of report.plugins) { assert.equal(p.status, 'updated'); assert.equal(p.after, '0.3.2'); assert.equal(p.repoRef, 'v0.3.2'); }
      assert.equal(report.gatewayRestarted, true);
      const log = fs.readFileSync(path.join(state, 'log'), 'utf8');
      if (mode === 'clean') { assert.match(log, /gateway stop --all/); assert.match(log, /work gateway start/); }
      for (const [profile, name] of profiles) {
        const ph = profile === 'default' ? home : path.join(home, 'profiles', profile);
        assert.match(fs.readFileSync(path.join(ph, 'plugins', name, 'plugin.yaml'), 'utf8'), /version: "0.3.2"/);
      }
    } else {
      assert.equal(git(clone, 'rev-parse', 'HEAD'), head);
      for (const p of report.plugins) {
        assert.equal(p.status, mode === 'catalog' ? 'current' : 'skipped'); assert.equal(p.after, '0.3.1');
        assert.match(p.error, mode === 'catalog' ? /catalog pin/ : mode.startsWith('dirty') ? /local changes/ : ['multi-origin', 'multi-origin-reversed', 'duplicate-origin', 'empty-extra-origin', 'no-origin'].includes(mode) ? /ambiguous origin/ : ['other-origin', 'rewritten-origin'].includes(mode) ? /origin/ : /not an ancestor/);
      }
      if (mode !== 'catalog') assert.ok(!fs.existsSync(path.join(state, 'log')), 'no Hermes mutation on refused source');
      if (mode.includes('origin')) assert.ok(!fs.existsSync(path.join(state, 'git.log')), 'no fetch on refused origin');
    }
  });
}

// A failure after the checkout moved to the new tag must put the old checkout
// back, branch and dependencies included, so the box never ends half-updated.
for (const mode of ['npm', 'hook']) {
  test(`Windows update rolls the checkout back when ${mode === 'npm' ? 'npm ci' : 'the post-update hook'} fails`, e2e, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-rollback-ps1-')); dirs.push(dir);
    const checkout = path.join(dir, 'app'), remote = path.join(dir, 'remote.git'), bin = path.join(dir, 'bin'), state = path.join(dir, 'state');
    for (const d of [checkout, bin, state]) fs.mkdirSync(d);
    execFileSync('git', ['init', '-q', '-b', 'main', checkout]);
    git(checkout, 'config', 'user.email', 'fixture@example.com'); git(checkout, 'config', 'user.name', 'fixture');
    fs.mkdirSync(path.join(checkout, 'desktop/scripts'), { recursive: true });
    for (const version of ['0.3.1', '0.3.2']) {
      fs.writeFileSync(path.join(checkout, 'desktop/package.json'), JSON.stringify({ version }));
      if (version === '0.3.2' && mode === 'hook') fs.writeFileSync(path.join(checkout, 'desktop/scripts/vm-post-update.ps1'), 'exit 1\r\n');
      git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', version); git(checkout, 'tag', `v${version}`);
    }
    execFileSync('git', ['clone', '-q', '--bare', checkout, remote]);
    git(checkout, 'reset', '-q', '--hard', 'v0.3.1');
    const head = git(checkout, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(bin, 'npm.cmd'), '@echo off\r\necho ci>>"%FAKE_NPM_LOG%"\r\nif defined FAKE_NPM_FAIL (findstr /c:"0.3.2" package.json >nul && exit /b 1)\r\nexit /b 0\r\n');
    const result = spawnSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT], {
      encoding: 'utf8', timeout: 120000,
      env: { ...process.env, PATH: `${bin};${gitBin};${process.env.PATH || process.env.Path}`, USERPROFILE: dir, LOCALAPPDATA: dir,
        FAKE_GIT_EXE: realGit, FAKE_GIT_REMOTE: remote, FAKE_GIT_LOG: path.join(state, 'git.log'),
        FAKE_NPM_LOG: path.join(state, 'npm.log'), ...(mode === 'npm' ? { FAKE_NPM_FAIL: '1' } : {}),
        ALANS_WAY_DESKTOP_DIR: checkout, ALANS_WAY_VM_DATA: path.join(dir, 'missing'), ALANS_WAY_VM_TAG: 'v0.3.2' },
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout.trim().split(/\r?\n/).filter((line) => line.startsWith('{')).at(-1));
    assert.equal(report.ok, false);
    assert.match(report.error, mode === 'npm' ? /npm ci failed\. Rolled back to v0\.3\.1/ : /post-update hook failed\. Rolled back to v0\.3\.1/);
    assert.equal(git(checkout, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
    assert.equal(git(checkout, 'rev-parse', 'HEAD'), head);
    assert.equal(JSON.parse(fs.readFileSync(path.join(checkout, 'desktop/package.json'), 'utf8')).version, '0.3.1');
    assert.equal(fs.readFileSync(path.join(state, 'npm.log'), 'utf8').trim().split(/\r?\n/).length, 2, 'dependencies reinstalled for the old checkout');
  });
}

// The Scheduled Task and loopback status cmdlets are functions in a small
// wrapper scope, so PowerShell resolves these fakes inside vm-update.ps1
// without touching the real task scheduler or network. The fake broker answers
// from the checkout package whenever the fake task is marked running.
function makeBrokerFixture(dir, checkout) {
  const bin = path.join(dir, 'broker-bin'), state = path.join(dir, 'broker-state'), data = path.join(dir, 'broker-data');
  const hermesHome = path.join(dir, 'hermes-home');
  for (const d of [bin, state, data, hermesHome]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(state, 'running'), 'fixture');
  fs.writeFileSync(path.join(data, 'config.json'), '{}');
  fs.writeFileSync(path.join(data, 'connection.json'), '{"url":"http://127.0.0.1:9465","token":"fixture"}');
  fs.writeFileSync(path.join(bin, 'npm.cmd'), '@echo off\r\necho ci>>"%FAKE_NPM_LOG%"\r\nexit /b 0\r\n');
  fs.writeFileSync(path.join(bin, 'hermes.cmd'), '@echo off\r\nexit /b 0\r\n');
  const wrapper = path.join(dir, 'run-update.ps1');
  const fakes = String.raw`
function Get-ScheduledTask {
  [CmdletBinding()]
  param($TaskName)
  if ($TaskName -ne 'AlansWay_Browser') { throw "unexpected task $TaskName" }
  return [pscustomobject]@{ TaskName = $TaskName }
}
function Stop-ScheduledTask {
  [CmdletBinding()]
  param($TaskName)
  Add-Content (Join-Path $env:FAKE_TASK_STATE 'task.log') "stop $TaskName"
  Remove-Item (Join-Path $env:FAKE_TASK_STATE 'running') -Force -ErrorAction SilentlyContinue
}
function Start-ScheduledTask {
  [CmdletBinding()]
  param($TaskName)
  Add-Content (Join-Path $env:FAKE_TASK_STATE 'task.log') "start $TaskName"
  if ($env:FAKE_TASK_FAIL_FIRST_START -and -not (Test-Path (Join-Path $env:FAKE_TASK_STATE 'start-failed-once'))) {
    New-Item (Join-Path $env:FAKE_TASK_STATE 'start-failed-once') -ItemType File -Force | Out-Null
    throw 'simulated start failure'
  }
  Set-Content (Join-Path $env:FAKE_TASK_STATE 'running') 'running'
}
function Invoke-RestMethod {
  [CmdletBinding()]
  param($Uri, $Headers, $TimeoutSec)
  if (-not (Test-Path (Join-Path $env:FAKE_TASK_STATE 'running'))) { throw 'broker is not running' }
  $pkg = Get-Content (Join-Path $env:FAKE_CHECKOUT 'desktop/package.json') -Raw | ConvertFrom-Json
  $version = [string]$pkg.version
  if ($env:FAKE_STATUS_VERSION) { $version = $env:FAKE_STATUS_VERSION }
  return [pscustomobject]@{ version = $version; busy = $false }
}
`;
  // Put the fakes and the real script in one script scope: command resolution
  // then deterministically finds the functions before the real cmdlets.
  fs.writeFileSync(wrapper, `${fakes}
${fs.readFileSync(SCRIPT, 'utf8')}`);
  return { bin, state, data, wrapper, hermesHome };
}

function makeCheckoutFixture(dir, { dropTargetTag = true } = {}) {
  const checkout = path.join(dir, 'app'), remote = path.join(dir, 'remote.git');
  fs.mkdirSync(checkout, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', checkout]);
  git(checkout, 'config', 'user.email', 'fixture@example.com'); git(checkout, 'config', 'user.name', 'fixture');
  fs.mkdirSync(path.join(checkout, 'desktop/scripts'), { recursive: true });
  for (const version of ['0.3.1', '0.3.2']) {
    fs.writeFileSync(path.join(checkout, 'desktop/package.json'), JSON.stringify({ version }));
    git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', version); git(checkout, 'tag', `v${version}`);
  }
  execFileSync('git', ['clone', '-q', '--bare', checkout, remote]);
  git(checkout, 'reset', '-q', '--hard', 'v0.3.1');
  if (dropTargetTag) git(checkout, 'tag', '-d', 'v0.3.2');
  return { checkout, remote, head: git(checkout, 'rev-parse', 'HEAD') };
}

function runBrokerUpdate(fixture, extraEnv = {}) {
  const { dir, checkout, remote, wrapper, bin, state, data } = fixture;
  return spawnSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', wrapper], {
    encoding: 'utf8', timeout: 120000,
    env: { ...process.env, PATH: `${bin};${gitBin};${process.env.PATH || process.env.Path}`, USERPROFILE: dir, LOCALAPPDATA: dir,
      FAKE_GIT_EXE: realGit, FAKE_GIT_REMOTE: remote, FAKE_GIT_LOG: path.join(state, 'git.log'),
      FAKE_NPM_LOG: path.join(state, 'npm.log'), FAKE_TASK_STATE: state, FAKE_CHECKOUT: checkout,
      HERMES_HOME: fixture.hermesHome, ALANS_WAY_DESKTOP_DIR: checkout, ALANS_WAY_VM_DATA: data, ALANS_WAY_VM_TAG: 'v0.3.2', ALANS_WAY_VM_HEALTH_WAIT: '4',
      ...extraEnv },
  });
}

function brokerUpdateFixture({ corruptRemote = false, dirty = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-service-ps1-')); dirs.push(dir);
  const base = makeCheckoutFixture(dir);
  const broker = makeBrokerFixture(dir, base.checkout);
  if (dirty) fs.writeFileSync(path.join(base.checkout, 'local.txt'), 'keep this');
  return { dir, ...base, ...broker, remote: corruptRemote ? path.join(dir, 'missing-remote.git') : base.remote };
}

const updateJson = (res) => {
  const lines = res.stdout.trim().split(/\r?\n/).filter((line) => line.startsWith('{'));
  assert.ok(lines.length, `no JSON result line in:\n${res.stdout}\n${res.stderr}`);
  return JSON.parse(lines.at(-1));
};
const taskLog = (state) => (fs.existsSync(path.join(state, 'task.log')) ? fs.readFileSync(path.join(state, 'task.log'), 'utf8').trim().split(/\r?\n/) : []);
const packageVersion = (checkout) => JSON.parse(fs.readFileSync(path.join(checkout, 'desktop/package.json'), 'utf8')).version;

test('Windows update success restarts the broker task on the new checkout', e2e, () => {
  const f = brokerUpdateFixture();
  const res = runBrokerUpdate(f);
  const report = updateJson(res);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(report.ok, true);
  assert.equal(report.version, '0.3.2');
  assert.equal(report.restarted, true);
  assert.equal(packageVersion(f.checkout), '0.3.2');
  assert.deepEqual(taskLog(f.state), ['stop AlansWay_Browser', 'start AlansWay_Browser']);
  assert.ok(fs.existsSync(path.join(f.state, 'running')));
});

test('Windows update download failure leaves the previous checkout and running broker alone', e2e, () => {
  const f = brokerUpdateFixture({ corruptRemote: true });
  const res = runBrokerUpdate(f);
  const report = updateJson(res);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.equal(report.ok, false);
  assert.match(report.error, /tag v0\.3\.2 is not in the checkout|could not be fetched/);
  assert.equal(git(f.checkout, 'rev-parse', 'HEAD'), f.head);
  assert.equal(packageVersion(f.checkout), '0.3.1');
  assert.deepEqual(taskLog(f.state), []);
  assert.ok(fs.existsSync(path.join(f.state, 'running')));
});

test('Windows update verification failure leaves the previous checkout and running broker alone', e2e, () => {
  const f = brokerUpdateFixture({ dirty: true });
  const res = runBrokerUpdate(f);
  const report = updateJson(res);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.equal(report.ok, false);
  assert.match(report.error, /checkout blocked by .*local change/);
  assert.equal(git(f.checkout, 'rev-parse', 'HEAD'), f.head);
  assert.equal(packageVersion(f.checkout), '0.3.1');
  assert.deepEqual(taskLog(f.state), []);
  assert.ok(fs.existsSync(path.join(f.state, 'running')));
});

test('Windows update rolls back and restarts the broker when the first task start fails', e2e, () => {
  const f = brokerUpdateFixture();
  const res = runBrokerUpdate(f, { FAKE_TASK_FAIL_FIRST_START: '1' });
  const report = updateJson(res);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.equal(report.ok, false);
  assert.match(report.error, /could not be restarted on v0\.3\.2\. Rolled back to v0\.3\.1 and restarted/);
  assert.equal(git(f.checkout, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.equal(git(f.checkout, 'rev-parse', 'HEAD'), f.head);
  assert.equal(packageVersion(f.checkout), '0.3.1');
  assert.deepEqual(taskLog(f.state), [
    'stop AlansWay_Browser', 'start AlansWay_Browser',
    'stop AlansWay_Browser', 'start AlansWay_Browser',
  ]);
  assert.ok(fs.existsSync(path.join(f.state, 'running')));
  assert.equal(fs.readFileSync(path.join(f.state, 'npm.log'), 'utf8').trim().split(/\r?\n/).length, 2);
});

test('Windows update rolls back and restarts the broker when the new version never verifies', e2e, () => {
  const f = brokerUpdateFixture();
  const res = runBrokerUpdate(f, { FAKE_STATUS_VERSION: '0.3.1' });
  const report = updateJson(res);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.equal(report.ok, false);
  assert.match(report.error, /browser host did not come back on v0\.3\.2\. Rolled back to v0\.3\.1 and restarted/);
  assert.equal(git(f.checkout, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.equal(git(f.checkout, 'rev-parse', 'HEAD'), f.head);
  assert.equal(packageVersion(f.checkout), '0.3.1');
  assert.deepEqual(taskLog(f.state), [
    'stop AlansWay_Browser', 'start AlansWay_Browser',
    'stop AlansWay_Browser', 'start AlansWay_Browser',
  ]);
  assert.ok(fs.existsSync(path.join(f.state, 'running')));
});
