// Runs the real scripts/vm-update.sh against a throwaway git remote and fake
// service managers on PATH. No real services, npm installs or VMs are touched.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync, execFileSync, spawn } = require('node:child_process');
const { vmPluginLines } = require('../src/vm-update.cjs');
const { pluginStepResult, runSteps } = require('../src/update-all.cjs');

const SCRIPT = path.join(__dirname, '../scripts/vm-update.sh');
const POST_HOOK = path.join(__dirname, '../scripts/vm-post-update.sh');
const WINDOWS_SCRIPT = path.join(__dirname, '../scripts/vm-update.ps1');
// /usr/bin/git is a license-gated stub until Xcode's license is accepted;
// the Command Line Tools git is not.
if (process.platform === 'darwin' && fs.existsSync('/Library/Developer/CommandLineTools/usr/bin/git')) {
  process.env.DEVELOPER_DIR = '/Library/Developer/CommandLineTools';
}
const REAL_GIT = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim() || '/usr/bin/git';
const tmpdirs = [], servers = [];
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
const mktemp = (prefix) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmpdirs.push(dir); return dir; };

function seedVersion(work, version) {
  fs.mkdirSync(path.join(work, 'desktop', 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(work, 'desktop', 'package.json'), JSON.stringify({ name: 'fixture', version }));
  fs.writeFileSync(path.join(work, 'desktop', 'scripts', 'vps-browser-host.cjs'), `// fixture host ${version}\n`);
  fs.writeFileSync(path.join(work, 'desktop', 'scripts', 'vm-post-update.sh'),
    '#!/bin/sh\n[ -z "${ALANS_WAY_VM_HOOK_LOG:-}" ] || echo "hook ran $1" >> "$ALANS_WAY_VM_HOOK_LOG"\n');
}
function makeRemote() {
  const remote = mktemp('vm-update-remote-');
  execFileSync('git', ['init', '--bare', '-q', remote]);
  const work = mktemp('vm-update-seed-');
  execFileSync('git', ['init', '-b', 'main', '-q', work]);
  git(work, 'config', 'user.email', 'fixture@example.com');
  git(work, 'config', 'user.name', 'fixture');
  seedVersion(work, '0.3.1');
  git(work, 'add', '.'); git(work, 'commit', '-q', '-m', 'v0.3.1'); git(work, 'tag', 'v0.3.1');
  seedVersion(work, '0.3.2');
  git(work, 'add', '.'); git(work, 'commit', '-q', '-m', 'v0.3.2'); git(work, 'tag', 'v0.3.2');
  git(work, 'remote', 'add', 'origin', remote);
  git(work, 'push', '-q', 'origin', 'main', '--tags');
  return remote;
}
function makeCheckout(remote, ref = 'v0.3.1') {
  const dir = mktemp('vm-update-checkout-');
  execFileSync('git', ['clone', '-q', remote, dir]);
  git(dir, 'checkout', '-q', ref);
  return dir;
}
function makeBin() {
  const bin = mktemp('vm-update-bin-');
  const marker = path.join(bin, 'services.log');
  // Substitute only fetch transport. Origin inspection still uses real Git,
  // including insteadOf expansion, so it cannot hide an unsafe destination.
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
if [ "$1" = -C ] && [ "$3" = fetch ]; then
  _remote="$("${REAL_GIT}" -C "$2" config --get fixture.fetchUrl)"
  if [ -n "$_remote" ]; then
    _dir="$2"; shift 3
    echo "fetch $_dir" >> "${marker}"
    case "$*" in
      '--tags origin') exec "${REAL_GIT}" -C "$_dir" fetch --tags "$_remote" '+refs/heads/*:refs/remotes/origin/*';;
      '--unshallow --tags origin') exec "${REAL_GIT}" -C "$_dir" fetch --unshallow --tags "$_remote" '+refs/heads/*:refs/remotes/origin/*';;
      *) echo 'unexpected fixture fetch arguments' >&2; exit 1;;
    esac
  fi
fi
exec "${REAL_GIT}" "$@"
`, { mode: 0o755 });
  // The fake systemctl answers is-system-running from bin/systemd-state; no
  // file means a live systemd, which is what most fixtures stand in for.
  fs.writeFileSync(path.join(bin, 'systemctl'), `#!/bin/sh
echo "systemctl $@" >> "${marker}"
if [ "\${1:-}" = "is-system-running" ]; then cat "${bin}/systemd-state" 2>/dev/null || echo running; fi
# A unit named in bin/inactive-units exists but is not running.
if [ "\${1:-}" = "is-active" ] || { [ "\${1:-}" = "--user" ] && [ "\${2:-}" = "is-active" ]; }; then
  for _a in "$@"; do grep -qxF -e "$_a" "${bin}/inactive-units" 2>/dev/null && exit 3; done
  if [ "\${1:-}" = "--user" ]; then
    for _a in "$@"; do grep -qxF -e "$_a" "${bin}/inactive-user-units" 2>/dev/null && exit 3; done
  fi
fi
# A unit named in bin/missing-units does not exist; every verb on it fails.
for _a in "$@"; do grep -qxF -e "$_a" "${bin}/missing-units" 2>/dev/null && { echo "Unit $_a.service not found." >&2; exit 1; }; done
# A hermes-gateway unit's state is tracked in the hermes fixture so a fake
# hermes can tell a stopped gateway apart from a running one.
_op="" _gw=0
for _a in "$@"; do case "$_a" in stop) _op=stopped;; start|restart) _op=running;; hermes-gateway|hermes-gateway.service) _gw=1;; esac; done
[ "$_gw" = 1 ] && [ -n "$_op" ] && [ -n "\${FAKE_HERMES_STATE:-}" ] && printf '%s\\n' "$_op" > "$FAKE_HERMES_STATE/gwstate"
exit 0
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'launchctl'), `#!/bin/sh\necho "launchctl $@" >> "${marker}"\nexit 0\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\necho "npm $@" >> "${marker}"\nexit 0\n`, { mode: 0o755 });
  // The closed PATH still reaches /usr/bin/sudo; a runner with passwordless sudo
  // (macOS CI) would rerun the fake supervisorctl with the test env scrubbed and
  // turn a deliberate failure into success. Default to "password required".
  fs.writeFileSync(path.join(bin, 'sudo'), `#!/bin/sh\n[ -f "${bin}/sudo-ok" ] || exit 1\n[ "$1" = -n ] && shift\nexec "$@"\n`, { mode: 0o755 });
  return { bin, marker };
}
// A fake supervisorctl driven by files under $FAKE_SUPERVISOR_STATE:
//   status           printed verbatim by `supervisorctl status` (the matching
//                    line only when a program name is passed)
//   pid.<name>       the pid `supervisorctl pid <name>` answers
//   next-pid.<name>  the pid `signal`/`start` promotes: the relaunched process
//   signal-fail      names whose `signal` exits 1 (a verb the host lacks)
//   drain-hold       names whose `signal` lands but keeps the old pid: the
//                    drain is still in flight when the wait ends
//   no-relaunch      names that stay STOPPED after `signal` (no autorestart)
//   restart-fail     names whose `restart` exits 1
// Like the real supervisorctl, status exits nonzero when any listed program
// is not RUNNING and pid exits nonzero for a program that is not RUNNING.
// A long-lived process whose argv carries the given words, so the script's
// program-by-command-line detection has something real to find.
const fakeDaemons = [];
function spawnDaemon(...args) {
  const child = spawn('node', ['-e', 'setInterval(()=>{}, 1000)', ...args], { stdio: 'ignore' });
  fakeDaemons.push(child);
  return child.pid;
}
function addSupervisor(bin, marker, state, sudoOnly = false) {
  fs.writeFileSync(path.join(bin, 'supervisorctl'), `#!/bin/sh
STATE="$FAKE_SUPERVISOR_STATE"
${sudoOnly ? '[ -n "${FAKE_SUDO:-}" ] || exit 1\n' : ''}case "\${1:-}" in
  status) if [ -n "\${2:-}" ]; then
            grep "^\${2} " "$STATE/status" 2>/dev/null
            awk -v n="\${2:-}" '$1 == n && $2 != "RUNNING" { bad = 1 } END { exit bad+0 }' "$STATE/status" 2>/dev/null || exit 3
            exit 0
          fi
          cat "$STATE/status" 2>/dev/null
          [ -f "$STATE/status" ] || exit 0
          awk 'NF > 1 && $2 != "RUNNING" { bad = 1 } END { exit bad+0 }' "$STATE/status" || exit 3
          exit 0;;
  pid) cat "$STATE/pid.\${2:-}" 2>/dev/null
       awk -v n="\${2:-}" '$1 == n { found = ($2 == "RUNNING") } END { exit !found }' "$STATE/status" 2>/dev/null || exit 7
       exit 0;;
  signal) n="\${3:-}"
          [ "\${2:-}" = "USR1" ] || [ "\${2:-}" = "SIGUSR1" ] || exit 1
          grep -qxF "$n" "$STATE/signal-fail" 2>/dev/null && exit 1
          grep -qxF "$n" "$STATE/drain-hold" 2>/dev/null \
            && { echo "supervisorctl signal \${2:-} $n" >> "${marker}"; exit 0; }
          cur="$(cat "$STATE/pid.$n" 2>/dev/null | tr -d '[:space:]')"
          case "$cur" in ''|0|*[!0-9]*) exit 1;; esac
          echo "supervisorctl signal \${2:-} $n" >> "${marker}"
          kill "$cur" 2>/dev/null
          newp="$(cat "$STATE/next-pid.$n" 2>/dev/null | tr -d '[:space:]')"
          grep -qxF "$n" "$STATE/no-relaunch" 2>/dev/null && newp=""
          case "$newp" in
            ''|*[!0-9]*)
              printf '0\\n' > "$STATE/pid.$n"
              awk -v n="$n" '$1 == n { $0 = n " STOPPED Oct 08 12:00 AM" } { print }' "$STATE/status" > "$STATE/status.tmp" \\
                && mv "$STATE/status.tmp" "$STATE/status";;
            *)
              printf '%s\\n' "$newp" > "$STATE/pid.$n"
              awk -v n="$n" -v p="$newp" '$1 == n { sub(/pid [0-9]+/, "pid " p) } { print }' "$STATE/status" > "$STATE/status.tmp" \\
                && mv "$STATE/status.tmp" "$STATE/status";;
          esac
          exit 0;;
  start) n="\${2:-}"
         cur="$(cat "$STATE/pid.$n" 2>/dev/null | tr -d '[:space:]')"
         case "$cur" in ''|0|*[!0-9]*) ;; *) exit 1;; esac
         newp="$(cat "$STATE/next-pid.$n" 2>/dev/null | tr -d '[:space:]')"
         case "$newp" in ''|*[!0-9]*) exit 1;; esac
         echo "supervisorctl start $n" >> "${marker}"
         printf '%s\\n' "$newp" > "$STATE/pid.$n"
         awk -v n="$n" -v p="$newp" '$1 == n { $0 = n " RUNNING pid " p ", uptime 0:00:01" } { print }' "$STATE/status" > "$STATE/status.tmp" \\
           && mv "$STATE/status.tmp" "$STATE/status"
         exit 0;;
  stop) n="\${2:-}"
        cur="$(cat "$STATE/pid.$n" 2>/dev/null | tr -d '[:space:]')"
        # Like the real verb, stop on a program that is not RUNNING answers
        # "not running" and exits nonzero.
        case "$cur" in ''|0|*[!0-9]*) echo "$n: ERROR (not running)"; exit 1;; esac
        echo "supervisorctl stop $n" >> "${marker}"
        kill "$cur" 2>/dev/null
        printf '0\\n' > "$STATE/pid.$n"
        awk -v n="$n" '$1 == n { $0 = n " STOPPED Oct 08 12:00 AM" } { print }' "$STATE/status" > "$STATE/status.tmp" \\
          && mv "$STATE/status.tmp" "$STATE/status"
        exit 0;;
  restart) echo "supervisorctl restart \${2:-}" >> "${marker}"
           grep -qxF "\${2:-}" "$STATE/restart-fail" 2>/dev/null && exit 1
           exit 0;;
esac
exit 0
`, { mode: 0o755 });
}
async function makeStatus(body) {
  const server = http.createServer((_req, res) => res.end(JSON.stringify(typeof body === 'function' ? body() : body)));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return server.address().port;
}
function makeDataDir(port) {
  const dir = mktemp('vm-update-data-');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port }));
  fs.writeFileSync(path.join(dir, 'app-token.json'), JSON.stringify({ token: 'fixture-token' }));
  return dir;
}
// A data dir laid out the way a configured install can leave it: the port is
// only on connection.json's url and the token only in a relocated file named
// by config.appTokenFile (vps-browser-host.cjs supports both).
function makeRelocatedDataDir(port) {
  const dir = mktemp('vm-update-data-');
  const tokenFile = path.join(dir, 'moved', 'token.json');
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'fixture-token' }));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ appTokenFile: tokenFile }));
  fs.writeFileSync(path.join(dir, 'connection.json'), JSON.stringify({ url: `http://127.0.0.1:${port}`, protocol: 1, host: 'vps' }));
  return dir;
}
const lastJson = (res) => {
  const lines = res.stdout.trim().split('\n').filter((line) => line.startsWith('{'));
  assert.ok(lines.length, `no JSON result line in:\n${res.stdout}\n${res.stderr}`);
  return JSON.parse(lines.at(-1));
};
// Async spawn: the status fixture is an in-process server, so a sync spawn
// would block the event loop and every health check would time out.
const runScript = (args, env) => new Promise((resolve, reject) => {
  const child = spawn('sh', [SCRIPT, ...args], { env: { ...process.env, ...env } });
  let stdout = '', stderr = '';
  const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`script timed out\n${stdout}\n${stderr}`)); }, 90000);
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('error', reject);
  child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
});
const envFor = (checkout, data, bin, extra = {}) => ({
  ALANS_WAY_DESKTOP_DIR: checkout,
  ALANS_WAY_VM_DATA: data,
  // A closed PATH and HOME so the script under test can never reach the real
  // hermes CLI, ~/.local/bin/hermes or ~/.hermes on the machine running them.
  PATH: `${bin}:/usr/bin:/bin`,
  HOME: data,
  ALANS_WAY_VM_OS: 'Linux',
  ALANS_WAY_VM_BUSY_WAIT: '2',
  ALANS_WAY_VM_BUSY_POLL: '1',
  ALANS_WAY_VM_HEALTH_WAIT: '6',
  ...extra,
});

let remote;
before(() => { remote = makeRemote(); });
after(() => {
  for (const server of servers) server.close();
  for (const child of fakeDaemons) { try { child.kill('SIGKILL'); } catch {} }
  for (const dir of tmpdirs) fs.rmSync(dir, { recursive: true, force: true });
});

test('the shipped scripts parse cleanly', () => {
  for (const file of [SCRIPT, POST_HOOK]) {
    const res = spawnSync('sh', ['-n', file], { encoding: 'utf8' });
    assert.equal(res.status, 0, `${file}: ${res.stderr}`);
  }
  assert.ok(fs.existsSync(WINDOWS_SCRIPT), 'the Windows guest twin ships alongside');
});

test('a tag update fetches, pins the checkout, restarts the broker and answers JSON', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const data = makeDataDir(port);
  const hookLog = path.join(data, 'hook.log');
  const res = await runScript(['v0.3.2'], envFor(checkout, data, bin, { ALANS_WAY_VM_HOOK_LOG: hookLog }));
  const result = lastJson(res);
  assert.deepEqual(result, { ok: true, version: '0.3.2', restarted: true, error: '', plugins: [], gatewayRestarted: false });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), git(checkout, 'rev-parse', 'v0.3.2^{commit}'));
  assert.match(fs.readFileSync(marker, 'utf8'), /restart hermes-alans-way-browser\.service/);
  assert.match(fs.readFileSync(hookLog, 'utf8'), /hook ran v0\.3\.2/, 'the new checkout post-update hook ran');
  assert.equal(fs.readFileSync(path.join(checkout, 'desktop', 'package.json'), 'utf8').includes('0.3.2'), true);
});

test('a Darwin guest restarts the LaunchAgent, not systemctl', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, { ALANS_WAY_VM_OS: 'Darwin' }));
  const result = lastJson(res);
  assert.equal(result.ok, true, res.stderr);
  assert.equal(result.restarted, true);
  assert.match(fs.readFileSync(marker, 'utf8'), /launchctl kickstart -k gui\/\d+\/com\.alans-way\.browser/);
  assert.doesNotMatch(fs.readFileSync(marker, 'utf8'), /systemctl/);
});

test('a checkout that does not land on the tag is a hard stop', async () => {
  const checkout = makeCheckout(remote);
  const { bin } = makeBin();
  const fakeGit = path.join(bin, 'git');
  fs.writeFileSync(fakeGit, `#!/bin/sh\nif [ "$1" = "-C" ] && [ "$3" = "rev-parse" ] && [ "$4" = "HEAD" ]; then echo 0000000000000000000000000000000000000000; exit 0; fi\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, { ALANS_WAY_VM_GIT: fakeGit }));
  const result = lastJson(res);
  assert.notEqual(res.status, 0);
  assert.equal(result.ok, false);
  assert.match(result.error, /did not land|refusing/i);
});

test('non-semver tags are refused before any git work', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  for (const tag of ['latest', 'v1.2', 'v1.2.3-rc.1', '../..']) {
    const res = await runScript([tag], envFor(checkout, makeDataDir(9), bin));
    assert.notEqual(res.status, 0, tag);
    assert.equal(lastJson(res).ok, false, tag);
  }
  assert.equal(fs.existsSync(marker), false, 'no service was touched');
  assert.equal(git(checkout, 'describe', '--tags', 'HEAD').trim(), 'v0.3.1');
});

test('a missing checkout reports an error instead of guessing', async () => {
  const { bin } = makeBin();
  const res = await runScript(['v0.3.2'], envFor(path.join(os.tmpdir(), 'definitely-missing-checkout'), mktemp('vm-update-nodata-'), bin));
  assert.notEqual(res.status, 0);
  assert.equal(lastJson(res).ok, false);
  assert.match(lastJson(res).error, /checkout/i);
});

test('--check reports the checkout version, live host version and busy flag', async () => {
  const checkout = makeCheckout(remote);
  const port = await makeStatus({ version: '0.3.1', busy: false });
  const res = await runScript(['--check'], envFor(checkout, makeDataDir(port), makeBin().bin));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.ok, true);
  assert.equal(result.version, '0.3.1');
  assert.equal(result.hostVersion, '0.3.1');
  assert.equal(result.busy, false);
});

test('a host that stays busy is skipped without touching the checkout', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  const port = await makeStatus({ version: '0.3.1', busy: true });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin));
  const result = lastJson(res);
  assert.notEqual(res.status, 0);
  assert.equal(result.ok, false);
  assert.match(result.error, /busy/i);
  assert.equal(git(checkout, 'describe', '--tags', 'HEAD').trim(), 'v0.3.1', 'the checkout was not moved');
});

test('a same-named local branch cannot stand in for a missing tag', async () => {
  const lonely = makeRemote();
  git(lonely, 'tag', '-d', 'v0.3.2');
  const checkout = makeCheckout(lonely);
  git(checkout, 'branch', 'v0.3.2', 'origin/main');
  const { bin, marker } = makeBin();
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin));
  const result = lastJson(res);
  assert.notEqual(res.status, 0, res.stdout);
  assert.equal(result.ok, false);
  assert.match(result.error, /tag v0\.3\.2/i);
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), git(checkout, 'rev-parse', 'v0.3.1^{commit}'), 'the checkout was not moved');
  assert.equal(fs.existsSync(marker), false, 'no service was touched');
});

test('a same-named local branch does not shadow a real tag', async () => {
  const checkout = makeCheckout(remote);
  git(checkout, 'branch', 'v0.3.2', 'v0.3.1');
  const { bin } = makeBin();
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.ok, true);
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), git(checkout, 'rev-parse', 'refs/tags/v0.3.2^{commit}'));
});

test('--help prints usage even when the script is piped over ssh stdin', () => {
  const res = spawnSync('sh', ['-s', '--', '--help'], { input: fs.readFileSync(SCRIPT, 'utf8'), encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /vm-update\.sh/);
  assert.match(res.stdout, /--check/);
  assert.doesNotMatch(res.stdout, /—/);
});

test('error strings carrying backslashes or quotes stay valid JSON', async () => {
  const checkout = makeCheckout(remote);
  const { bin } = makeBin();
  const res = await runScript(['v1.2.3\\x"y'], envFor(checkout, makeDataDir(9), bin));
  assert.notEqual(res.status, 0);
  const result = lastJson(res);
  assert.equal(result.ok, false);
  assert.match(result.error, /v1\.2\.3\\x"y/);
});

test('the status read follows connection.json and a relocated token file', async () => {
  const checkout = makeCheckout(remote);
  const port = await makeStatus({ version: '0.3.1', busy: false });
  const res = await runScript(['--check'], envFor(checkout, makeRelocatedDataDir(port), makeBin().bin));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.ok, true);
  assert.equal(result.hostVersion, '0.3.1');
});

test('the busy gate still applies when the data dir was relocated', async () => {
  const checkout = makeCheckout(remote);
  const { bin } = makeBin();
  const port = await makeStatus({ version: '0.3.1', busy: true });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeRelocatedDataDir(port), bin));
  const result = lastJson(res);
  assert.notEqual(res.status, 0);
  assert.equal(result.ok, false);
  assert.match(result.error, /busy/i);
  assert.equal(git(checkout, 'describe', '--tags', 'HEAD').trim(), 'v0.3.1', 'the checkout was not moved');
});

test('the Windows twin pins full tag refs and retries the fetch like the POSIX script', () => {
  const ps1 = fs.readFileSync(WINDOWS_SCRIPT, 'utf8');
  assert.match(ps1, /refs\/tags\//, 'resolves refs/tags/<tag>, never a loose name');
  assert.doesNotMatch(ps1, /rev-parse --verify -q "\$Tag\^\{commit\}"/, 'no loose tag lookup left');
  assert.match(ps1, /--unshallow/, 'keeps the shallow-fetch fallback');
  assert.match(ps1, /--depth=1000000/, 'keeps the deep-fetch fallback');
  assert.match(ps1, /connection\.json/, 'reads the broker-written connection file');
  assert.match(ps1, /'plugins', 'update'/, 'plugin updates go through hermes plugins update');
  assert.match(ps1, /'gateway', 'restart'/, 'one drain-restart through hermes gateway restart');
  assert.match(ps1, /RedirectStandardInput/, 'hermes runs with stdin closed so no consent prompt can be answered');
  assert.match(ps1, /needs_approval/, 'consent gates surface as needs_approval');
  assert.match(ps1, /'rev-parse', '--is-shallow-repository'/, 'unshallows even after a successful tag fetch');
  assert.match(ps1, /merge-base.*--is-ancestor.*HEAD/, 'refuses backward or divergent host checkout');
  assert.match(ps1, /local change\(s\)/, 'reports dirty checkout count');
  assert.match(ps1, /version unchanged or unverified/, 'does not claim same-version plugin updates');
  assert.match(ps1, /at catalog pin.*\$err = \$full/, 'keeps the pin reason');
  assert.doesNotMatch(ps1, /--yes|--force/, 'no consent bypass flags');
});

// The Windows twin cannot run under the harness (no PowerShell on CI), so
// these assert the live-gateway flow the POSIX script's tests execute: a
// blocked classification, every profile stopped, refused-only retries, and
// the previously running gateways started again.
test('the Windows twin ports the live-gateway refusal flow', () => {
  const ps1 = fs.readFileSync(WINDOWS_SCRIPT, 'utf8');
  assert.match(ps1, /Cannot update plugin files while the messaging gateway is running/,
    'classifies the live-gateway refusal instead of treating it as a failure');
  assert.match(ps1, /'blocked'/, 'the refusal reports its own blocked status');
  assert.match(ps1, /'gateway', 'stop', '--help'/, 'probes whether the atomic stop is available');
  assert.match(ps1, /'gateway', 'stop', '--all'/, 'uses the atomic stop when available');
  assert.match(ps1, /@\('-p', \$prof\.name, 'gateway', 'stop'\)/, 'older Hermes stops each named profile');
  assert.match(ps1, /gateway\.pid/, 'snapshots standalone named gateways from their pid files');
  assert.match(ps1, /@\('-p', \$name, 'gateway', 'start'\)/, 'restarts each live named gateway');
  assert.match(ps1, /'gateway', 'start'/, 'always starts the default gateway again');
  assert.doesNotMatch(ps1, /--allow-live-gateway/, 'the dangerous bypass flag is never passed');
  assert.doesNotMatch(ps1, /Select-Object -Last 2/,
    'keeps the whole refusal text, not the old last-two-lines cut');
});

// --- Hermes plugin phase --------------------------------------------------
// A fake `hermes` on PATH. Control files under the state dir decide outcomes:
//   $STATE/mode.<profile>.<name>  update|current|consent|fail|caps
//   $STATE/gwfail                  makes `gateway restart` exit 1
//   $STATE/gwguard                 refuses `plugins update` while the gateway
//                                  is live, like the recent-hermes guard
//   $STATE/gwstate[.<profile>]     unmanaged gateway state; named profiles
//                                  fall back to the global file when absent
//   $STATE/stop-all                advertises `gateway stop --all`
//   $STATE/startfail.<profile>     makes that profile's gateway start fail
//   $STATE/updated-version         the version "update" writes to plugin.yaml
//   $STATE/hermes.log              one line per invocation
//   $STATE/restarts.log            one line per `gateway restart`
// $FAKE_SVC_LOG (when set) also gets one line per invocation, so a test can
// interleave hermes calls with the service-manager marker log.
const FAKE_HERMES = `#!/bin/sh
STATE="$FAKE_HERMES_STATE"
P=default
if [ "\${1:-}" = "-p" ]; then P="$2"; shift 2; fi
printf 'hermes -p %s %s\\n' "$P" "$*" >> "$STATE/hermes.log"
[ -f "$STATE/delay" ] && sleep "$(cat "$STATE/delay")"
[ -n "\${FAKE_SVC_LOG:-}" ] && printf 'hermes -p %s %s\\n' "$P" "$*" >> "$FAKE_SVC_LOG"
GWFILE="$STATE/gwstate"
GWPROFILE="$GWFILE"
if [ "$P" != default ]; then
  GWPROFILE="$STATE/gwstate.$P"
  [ -f "$GWPROFILE" ] && GWFILE="$GWPROFILE"
fi
# The gateway counts as live while a supervisor program reports RUNNING whose
# process argv carries 'gateway run' (the same match the script uses), or
# while a fixture without supervisord left its profile state at "running".
gw_live() {
  [ -f "$STATE/gwguard" ] || return 1
  if [ -n "\${FAKE_SUPERVISOR_STATE:-}" ] && [ -f "$FAKE_SUPERVISOR_STATE/status" ]; then
    while read -r _n _s _rest; do
      [ "$_s" = "RUNNING" ] || continue
      _p="$(cat "$FAKE_SUPERVISOR_STATE/pid.$_n" 2>/dev/null | tr -d '[:space:]')"
      case "$_p" in ''|0|*[!0-9]*) continue;; esac
      ps -p "$_p" -o args= 2>/dev/null | grep -q 'gateway run' && return 0
    done < "$FAKE_SUPERVISOR_STATE/status"
  fi
  [ "$(cat "$GWFILE" 2>/dev/null || true)" = "running" ]
}
if [ "$1" = --version ]; then echo "Hermes Agent v0.21.6+12.gabc (2026.9.24) · stable"; echo 'Up to date'; exit 0; fi
if [ "$1" = update ] && [ "\${2:-}" = --check ]; then
  echo '→ Update channel: stable'; cat "$STATE/check-out" 2>/dev/null || echo '✓ Already up to date.'; exit 0
fi
if [ "$1" = gateway ] && [ "$2" = status ]; then
  if [ "$(cat "$GWFILE" 2>/dev/null)" = running ]; then echo '✓ Gateway is running (PID: 42)'; else echo '✗ Gateway is not running'; fi
  exit 0
fi
if [ "$1" = gateway ] && [ "$2" = restart ]; then
  if [ -f "$STATE/gwfail" ]; then echo 'gateway restart refused'; exit 1; fi
  printf 'restart\\n' >> "$STATE/restarts.log"; exit 0
fi
if [ "$1" = gateway ] && [ "$2" = stop ] && [ "\${3:-}" = --help ]; then
  if [ -f "$STATE/stop-all" ]; then echo 'usage: hermes gateway stop [--all]'; else echo 'usage: hermes gateway stop'; fi
  exit 0
fi
if [ "$1" = gateway ] && [ "$2" = stop ] && [ "\${3:-}" = --all ]; then
  printf 'stopped\\n' > "$STATE/gwstate"
  for _f in "$STATE"/gwstate.*; do [ -f "$_f" ] && printf 'stopped\\n' > "$_f"; done
  exit 0
fi
if [ "$1" = gateway ] && [ "$2" = stop ]; then printf 'stopped\\n' > "$GWPROFILE"; exit 0; fi
if [ "$1" = gateway ] && [ "$2" = start ]; then
  [ -f "$STATE/startfail.$P" ] && { echo 'gateway start refused'; exit 1; }
  printf 'running\\n' > "$GWPROFILE"; exit 0
fi
if [ "$1" = plugins ] && [ "$2" = update ]; then
  name="$3"
  if gw_live; then
    echo 'Cannot update plugin files while the messaging gateway is running and its loaded plugin callbacks import from the installed checkouts.'
    echo 'Run \`hermes gateway stop\`, apply the change, then \`hermes gateway start\`.'
    echo 'To skip this check pass --allow-live-gateway (callbacks may fail until restart).'
    exit 1
  fi
  if [ "$P" = default ]; then PH="$HERMES_HOME"; else PH="$HERMES_HOME/profiles/$P"; fi
  mode="$(cat "$STATE/mode.$P.$name" 2>/dev/null || echo update)"
  case "$mode" in
    recopy)
      src="$(/usr/bin/env python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]]["source"])' "$PH/plugins/.install-metadata.json" "$name")"
      repo="\${src%%#*}"; sub="\${src#*#}"
      tmp="$STATE/recopy.$P.$name"
      git clone -q --depth 1 "$repo" "$tmp" || exit 1
      cp "$tmp/$sub/plugin.yaml" "$PH/plugins/$name/plugin.yaml" || exit 1
      rm -rf "$tmp"
      echo "Plugin $name updated."; exit 0;;
    current) echo "Plugin $name is already up to date."; exit 0;;
    catalog) echo "Plugin $name is already at catalog pin abc123."; exit 0;;
    noop) echo "Plugin $name updated."; exit 0;;
    consent) echo 'Non-interactive session: update NOT applied (fail closed).'
             echo "Update of $name not applied: Updating '$name' to abc1234 adds tools.new; Confirm to continue."
             exit 1;;
    fail) echo 'Error: plugin registry unreachable'; exit 1;;
    *) v="$(cat "$STATE/updated-version" 2>/dev/null || echo 9.9.9)"
       sed "s/^version:.*/version: \\"$v\\"/" "$PH/plugins/$name/plugin.yaml" > "$PH/plugins/$name/plugin.yaml.tmp" \\
         && mv "$PH/plugins/$name/plugin.yaml.tmp" "$PH/plugins/$name/plugin.yaml"
       echo "Plugin $name updated."
       if [ "$mode" = caps ]; then
         echo "Plugin $name has new capabilities; review them with hermes plugins capabilities $name."
         echo 'Non-interactive session: capabilities NOT granted (fail closed).'
       fi
       exit 0;;
  esac
fi
echo "unexpected call: $*"; exit 2
`;
function makeHermesState() {
  const state = mktemp('vm-update-hermes-state-');
  fs.writeFileSync(path.join(state, 'updated-version'), '0.6.2');
  return state;
}
function addHermes(bin, state) {
  fs.writeFileSync(path.join(bin, 'hermes'), FAKE_HERMES, { mode: 0o755 });
  return { log: () => (fs.existsSync(path.join(state, 'hermes.log')) ? fs.readFileSync(path.join(state, 'hermes.log'), 'utf8') : ''),
    restarts: () => (fs.existsSync(path.join(state, 'restarts.log')) ? fs.readFileSync(path.join(state, 'restarts.log'), 'utf8').trim().split('\n').length : 0) };
}
function makeHermesHome() {
  const home = mktemp('vm-update-hermes-home-');
  fs.mkdirSync(path.join(home, 'plugins'), { recursive: true });
  return home;
}
function addProfile(home, name) {
  const dir = path.join(home, 'profiles', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.yaml'), 'model: fixture\n');
}
// A plugin install: <home>/plugins/<name>/plugin.yaml plus an entry in the
// profile's .install-metadata.json (the file `hermes plugins update` reads).
function addPlugin(home, profile, name, version, entry) {
  const ph = profile === 'default' ? home : path.join(home, 'profiles', profile);
  const dir = path.join(ph, 'plugins', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.yaml'), `name: ${name}\nversion: "${version}"\n`);
  const metaPath = path.join(ph, 'plugins', '.install-metadata.json');
  const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8')) : {};
  meta[name] = entry || { pinned: false, revision: 'aaa111', source: 'https://example.com/repo.git' };
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
}
// An alans-way-agents clone (what `file://` plugin sources point at) pinned to
// the older release tag v0.6.0; the remote also carries v0.6.2.
function makePluginClone(versions = ['0.6.0', '0.6.2']) {
  const remoteDir = mktemp('alans-way-agents-remote-');
  execFileSync('git', ['init', '--bare', '-q', remoteDir]);
  const work = mktemp('alans-way-agents-seed-');
  execFileSync('git', ['init', '-b', 'main', '-q', work]);
  git(work, 'config', 'user.email', 'fixture@example.com');
  git(work, 'config', 'user.name', 'fixture');
  for (const version of versions) {
    for (const name of ['alans-way', 'alans-way-computer']) {
      fs.mkdirSync(path.join(work, name), { recursive: true });
      fs.writeFileSync(path.join(work, name, 'plugin.yaml'), `name: ${name}\nversion: "${version}"\n`);
    }
    git(work, 'add', '.'); git(work, 'commit', '-q', '-m', `v${version}`); git(work, 'tag', `v${version}`);
  }
  git(work, 'remote', 'add', 'origin', remoteDir);
  git(work, 'push', '-q', 'origin', 'main', '--tags');
  const clone = mktemp('alans-way-agents-clone-');
  execFileSync('git', ['clone', '-q', remoteDir, clone]);
  git(clone, 'config', 'user.email', 'fixture@example.com');
  git(clone, 'config', 'user.name', 'fixture');
  git(clone, 'checkout', '-q', `refs/tags/v${versions[0]}`);
  // The production origin identity, with fetches redirected to the local fixture.
  git(clone, 'config', 'fixture.fetchUrl', remoteDir);
  git(clone, 'remote', 'set-url', 'origin', 'https://github.com/capthvnsen/alans-way-agents.git');
  return clone;
}
const pluginEnv = (home, state) => ({ HERMES_HOME: home, FAKE_HERMES_STATE: state });

test('--check also reports Hermes, its update verdict, the plugin version and the gateway', async () => {
  const checkout = makeCheckout(remote);
  const { bin } = makeBin();
  const state = makeHermesState();
  addHermes(bin, state);
  fs.writeFileSync(path.join(state, 'check-out'), '→ Selected release available: stable v0.21.7 (71d34bad1045)\n  Run `hermes update` to install it.\n');
  fs.writeFileSync(path.join(state, 'gwstate'), 'running\n');
  const home = makeHermesHome();
  addProfile(home, 'coder');
  addPlugin(home, 'coder', 'alans-way', '0.20.0');
  addPlugin(home, 'default', 'alans-way', '0.21.0');
  addPlugin(home, 'default', 'alans-way-computer', '0.7.0');
  const port = await makeStatus({ version: '0.3.1', busy: false });
  const result = lastJson(await runScript(['--check'], envFor(checkout, makeDataDir(port), bin, pluginEnv(home, state))));
  assert.equal(result.ok, true);
  assert.equal(result.hostVersion, '0.3.1', 'the browser host fields are unchanged');
  assert.equal(result.hermesVersion, 'Hermes Agent v0.21.6+12.gabc (2026.9.24) · stable');
  assert.equal(result.hermesCheck, '→ Selected release available: stable v0.21.7 (71d34bad1045)', 'only the verdict line, not the advice under it');
  assert.equal(result.pluginVersion, '0.21.0', 'the default profile wins');
  assert.deepEqual(result.plugins, [
    { name: 'alans-way', profile: 'default', version: '0.21.0' },
    { name: 'alans-way-computer', profile: 'default', version: '0.7.0' },
    { name: 'alans-way', profile: 'coder', version: '0.20.0' },
  ]);
  assert.equal(result.gatewayRunning, true);
  fs.writeFileSync(path.join(state, 'gwstate'), 'stopped\n');
  assert.equal(lastJson(await runScript(['--check'], envFor(checkout, makeDataDir(port), bin, pluginEnv(home, state)))).gatewayRunning, false);
});

test('--check asks Hermes for its version, update verdict and gateway at the same time', async () => {
  const { bin } = makeBin();
  const state = makeHermesState();
  addHermes(bin, state);
  fs.writeFileSync(path.join(state, 'delay'), '1');
  fs.writeFileSync(path.join(state, 'gwstate'), 'running\n');
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.21.0');
  const port = await makeStatus({ version: '0.3.1', busy: false });
  const began = Date.now();
  const result = lastJson(await runScript(['--check'], envFor(makeCheckout(remote), makeDataDir(port), bin, pluginEnv(home, state))));
  const took = Date.now() - began;
  assert.equal(result.hermesVersion, 'Hermes Agent v0.21.6+12.gabc (2026.9.24) · stable');
  assert.equal(result.hermesCheck, '✓ Already up to date.');
  assert.equal(result.gatewayRunning, true);
  assert.ok(took < 2800, `three one-second Hermes calls took ${took} ms; they ran one after another`);
  assert.deepEqual(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('vm-update-check.')), [], 'no scratch directory is left behind');
});

test('--check without hermes reports empty Hermes fields and no gateway verdict', async () => {
  const port = await makeStatus({ version: '0.3.1', busy: false });
  const result = lastJson(await runScript(['--check'], envFor(makeCheckout(remote), makeDataDir(port), makeBin().bin, pluginEnv(makeHermesHome(), makeHermesState()))));
  assert.deepEqual([result.ok, result.hermesVersion, result.hermesCheck, result.pluginVersion, result.gatewayRunning], [true, '', '', '', null]);
});

test('--check and --plugins run where no browser host checkout exists (a local Hermes)', async () => {
  const { bin } = makeBin();
  const state = makeHermesState();
  const { restarts } = addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  const missing = path.join(os.tmpdir(), 'definitely-missing-checkout');
  const check = lastJson(await runScript(['--check'], envFor(missing, mktemp('vm-update-nodata-'), bin, pluginEnv(home, state))));
  assert.deepEqual([check.ok, check.version, check.pluginVersion], [true, '', '0.6.1']);
  const res = await runScript(['--plugins'], envFor(missing, mktemp('vm-update-nodata-'), bin, pluginEnv(home, state)));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.ok, true);
  assert.deepEqual(result.plugins.map((p) => [p.name, p.before, p.after, p.status]), [['alans-way', '0.6.1', '0.6.2', 'updated']]);
  assert.equal(result.gatewayRestarted, true);
  assert.equal(restarts(), 1);
  assert.doesNotMatch(res.stdout, /checkout pinned|browser host restarted/, 'the browser host is never touched');
});

test('a VM without hermes still updates and reports an empty plugin list', async () => {
  const checkout = makeCheckout(remote);
  const { bin } = makeBin();
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, pluginEnv(makeHermesHome(), mktemp('vm-update-hermes-state-'))));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.ok, true);
  assert.deepEqual(result.plugins, []);
  assert.equal(result.gatewayRestarted, false);
});

test('a file-sourced plugin advances its clone to the newest tag, updates and restarts the gateway once', async () => {
  const checkout = makeCheckout(remote);
  const { bin } = makeBin();
  const state = makeHermesState();
  const { log, restarts } = addHermes(bin, state);
  const home = makeHermesHome();
  const clone = makePluginClone();
  addPlugin(home, 'default', 'alans-way', '0.6.1', { pinned: false, revision: 'aaa111', source: `file://${clone}#alans-way` });
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['--plugins'], envFor('', makeDataDir(port), bin, pluginEnv(home, state)));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.ok, true);
  assert.deepEqual(result.plugins, [
    { profile: 'default', name: 'alans-way', before: '0.6.1', after: '0.6.2', status: 'updated', repoRef: 'v0.6.2' }]);
  assert.equal(result.gatewayRestarted, true);
  assert.equal(restarts(), 1);
  assert.equal(git(clone, 'rev-parse', 'HEAD'), git(clone, 'rev-parse', 'refs/tags/v0.6.2^{commit}'), 'clone pinned to the newest tag');
  assert.match(log(), /plugins update alans-way/, 'update went through hermes');
});

test('plugin updates across profiles restart the gateway a single time', async () => {
  const checkout = makeCheckout(remote);
  const { bin } = makeBin();
  const state = makeHermesState();
  const { restarts } = addHermes(bin, state);
  const home = makeHermesHome();
  const clone = makePluginClone();
  const entry = { pinned: false, revision: 'aaa111', source: `file://${clone}#alans-way` };
  addPlugin(home, 'default', 'alans-way', '0.6.1', entry);
  addProfile(home, 'alpha');
  addPlugin(home, 'alpha', 'alans-way', '0.5.0', entry);
  addPlugin(home, 'alpha', 'alans-way-computer', '0.5.0', { ...entry, source: `file://${clone}#alans-way-computer` });
  addProfile(home, 'beta');
  addPlugin(home, 'beta', 'alans-way', '0.5.0', entry);
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['--plugins'], envFor('', makeDataDir(port), bin, pluginEnv(home, state)));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.plugins.length, 4);
  for (const p of result.plugins) assert.equal(p.status, 'updated', JSON.stringify(p));
  assert.equal(result.gatewayRestarted, true);
  assert.equal(restarts(), 1, 'one gateway restart per VM');
});

test('a current plugin means no gateway restart', async () => {
  const checkout = makeCheckout(remote);
  const { bin } = makeBin();
  const state = makeHermesState();
  const { restarts } = addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.2');
  fs.writeFileSync(path.join(state, 'mode.default.alans-way'), 'current');
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, pluginEnv(home, state)));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(result.plugins[0], { profile: 'default', name: 'alans-way', before: '0.6.2', after: '0.6.2', status: 'current', error: 'Plugin alans-way is already up to date.' });
  assert.equal(result.gatewayRestarted, false);
  assert.equal(restarts(), 0);
});

test('a consent-gated update reports needs_approval, never answers a prompt and never restarts', async () => {
  const checkout = makeCheckout(remote);
  const { bin } = makeBin();
  const state = makeHermesState();
  const { log, restarts } = addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  fs.writeFileSync(path.join(state, 'mode.default.alans-way'), 'consent');
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, pluginEnv(home, state)));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.ok, true, 'a plugin consent gate is never a VM failure');
  assert.equal(result.plugins[0].status, 'needs_approval');
  assert.equal(result.plugins[0].after, '0.6.1', 'nothing was applied');
  assert.equal(result.gatewayRestarted, false);
  assert.equal(restarts(), 0);
  assert.doesNotMatch(log(), /--yes|--force/, 'no consent bypass flags');
});

test('a plugin update failure is a warning, not a VM failure', async () => {
  const checkout = makeCheckout(remote);
  const { bin } = makeBin();
  const state = makeHermesState();
  addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  fs.writeFileSync(path.join(state, 'mode.default.alans-way'), 'fail');
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, pluginEnv(home, state)));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.ok, true);
  assert.equal(result.plugins[0].status, 'failed');
  assert.match(result.plugins[0].error, /registry unreachable/);
  assert.equal(result.gatewayRestarted, false);
});

test('a plugin clone with local changes is left alone and the plugin reported skipped', async () => {
  const checkout = makeCheckout(remote);
  const { bin } = makeBin();
  const state = makeHermesState();
  const { log, restarts } = addHermes(bin, state);
  const home = makeHermesHome();
  const clone = makePluginClone();
  fs.writeFileSync(path.join(clone, 'dirty.txt'), 'local edit\n');
  addPlugin(home, 'default', 'alans-way', '0.6.1', { pinned: false, revision: 'aaa111', source: `file://${clone}#alans-way` });
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['--plugins'], envFor('', makeDataDir(port), bin, pluginEnv(home, state)));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.plugins[0].status, 'skipped');
  assert.match(result.plugins[0].error, /local changes/);
  assert.equal(git(clone, 'rev-parse', 'HEAD'), git(clone, 'rev-parse', 'refs/tags/v0.6.0^{commit}'), 'clone untouched');
  assert.doesNotMatch(log(), /plugins update/, 'a dirty clone skips the plugin update');
  assert.equal(restarts(), 0);
});

test('a plugin clone on a diverged commit is left alone and reported skipped', async () => {
  const checkout = makeCheckout(remote);
  const { bin } = makeBin();
  const state = makeHermesState();
  const { log } = addHermes(bin, state);
  const home = makeHermesHome();
  const clone = makePluginClone();
  fs.writeFileSync(path.join(clone, 'dev.txt'), 'dev commit\n');
  git(clone, 'add', 'dev.txt'); git(clone, 'commit', '-q', '-m', 'diverged');
  addPlugin(home, 'default', 'alans-way', '0.6.1', { pinned: false, revision: 'aaa111', source: `file://${clone}#alans-way` });
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['--plugins'], envFor('', makeDataDir(port), bin, pluginEnv(home, state)));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.plugins[0].status, 'skipped');
  assert.doesNotMatch(log(), /plugins update/);
});

test('a catalog-installed plugin updates through hermes and never consults a clone', async () => {
  const checkout = makeCheckout(remote);
  const { bin } = makeBin();
  const state = makeHermesState();
  const { log, restarts } = addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1', {
    catalog: { name: 'alans-way', pin: 'bbb222', repo: 'https://example.com/alans-way-agents', sha: 'bbb222', tier: 'official' },
    pinned: true, revision: 'bbb222', source: 'https://example.com/alans-way-agents',
  });
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, pluginEnv(home, state)));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.plugins[0].status, 'updated');
  assert.match(log(), /plugins update alans-way/);
  assert.equal(restarts(), 1);
});

test('a VM with hermes but no managed plugins reports an empty plugin list', async () => {
  const checkout = makeCheckout(remote);
  const { bin } = makeBin();
  const state = makeHermesState();
  const { restarts } = addHermes(bin, state);
  const home = makeHermesHome();
  addProfile(home, 'alpha');
  addPlugin(home, 'alpha', 'unrelated-plugin', '1.0.0');
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, pluginEnv(home, state)));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(result.plugins, []);
  assert.equal(result.gatewayRestarted, false);
  assert.equal(restarts(), 0);
});

// --- guests without systemd ------------------------------------------------
// A VM image can ship a systemctl binary that answers "offline"; the services
// then live under supervisord and restart through supervisorctl.

test('a guest without systemd restarts the broker through its supervisord program', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const sstate = mktemp('vm-update-supervisor-');
  const pid = spawnDaemon('vps-browser-host.cjs', 'serve');
  fs.writeFileSync(path.join(sstate, 'status'), `worker-one RUNNING pid ${pid}, uptime 0:01:00\n`);
  fs.writeFileSync(path.join(sstate, 'pid.worker-one'), `${pid}\n`);
  addSupervisor(bin, marker, sstate);
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin,
    { FAKE_SUPERVISOR_STATE: sstate, ...pluginEnv(makeHermesHome(), mktemp('vm-update-hermes-state-')) }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.ok, true);
  assert.equal(result.restarted, true);
  const markerText = fs.readFileSync(marker, 'utf8');
  assert.match(markerText, /supervisorctl restart worker-one/);
  assert.doesNotMatch(markerText, /systemctl (--user )?restart/);
});

test('a stopped broker program resolves through its supervisor conf command line', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const sstate = mktemp('vm-update-supervisor-');
  fs.writeFileSync(path.join(sstate, 'status'), 'unrelated RUNNING pid 1, uptime 9:09:09\n');
  fs.writeFileSync(path.join(sstate, 'pid.unrelated'), '1\n');
  addSupervisor(bin, marker, sstate);
  const confdir = mktemp('vm-update-confd-');
  fs.writeFileSync(path.join(confdir, 'apps.conf'),
    '[program:browser-svc]\ncommand=/usr/bin/node /opt/x/vps-browser-host.cjs serve\nautorestart=unexpected\n');
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, {
    FAKE_SUPERVISOR_STATE: sstate,
    ALANS_WAY_VM_SUPERVISOR_CONFS: `${confdir}/*.conf`,
    ...pluginEnv(makeHermesHome(), mktemp('vm-update-hermes-state-')),
  }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.restarted, true);
  assert.match(fs.readFileSync(marker, 'utf8'), /supervisorctl restart browser-svc/);
});

test('an unresolvable broker program names supervisorctl, never a dead systemctl', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const sstate = mktemp('vm-update-supervisor-');
  fs.writeFileSync(path.join(sstate, 'status'), '');
  addSupervisor(bin, marker, sstate);
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin,
    { FAKE_SUPERVISOR_STATE: sstate, ALANS_WAY_VM_SUPERVISOR_CONFS: `${mktemp('vm-update-confd-')}/*.conf`,
      ...pluginEnv(makeHermesHome(), mktemp('vm-update-hermes-state-')) }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.restarted, false);
  assert.match(res.stdout, /supervisorctl status/);
  assert.doesNotMatch(res.stdout, /run: systemctl/);
  assert.doesNotMatch(fs.readFileSync(marker, 'utf8'), /systemctl (--user )?restart/);
});

test('a plugin change drains a supervisord-managed gateway through SIGUSR1', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const state = makeHermesState();
  const { log, restarts } = addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  const sstate = mktemp('vm-update-supervisor-');
  const pid = spawnDaemon('hermes', 'gateway', 'run', '--no-supervise');
  const pid2 = spawnDaemon('hermes', 'gateway', 'run', '--no-supervise');
  fs.writeFileSync(path.join(sstate, 'status'), `gw-one RUNNING pid ${pid}, uptime 0:02:00\n`);
  fs.writeFileSync(path.join(sstate, 'pid.gw-one'), `${pid}\n`);
  fs.writeFileSync(path.join(sstate, 'next-pid.gw-one'), `${pid2}\n`);
  addSupervisor(bin, marker, sstate);
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin,
    { FAKE_SUPERVISOR_STATE: sstate, ...pluginEnv(home, state) }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.plugins[0].status, 'updated');
  assert.equal(result.gatewayRestarted, true);
  assert.equal(result.gatewayRestartCmd, 'supervisorctl signal USR1 gw-one');
  assert.equal(restarts(), 0, 'no hermes gateway restart on a supervisord guest');
  assert.doesNotMatch(log(), /gateway restart/);
  const markerText = fs.readFileSync(marker, 'utf8');
  assert.match(markerText, /supervisorctl signal USR1 gw-one/);
  assert.doesNotMatch(markerText, /supervisorctl restart/, 'a drain restart never escalates to SIGKILL');
});

test('a gateway still down after the drain is started through supervisorctl', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const state = makeHermesState();
  const { restarts } = addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  const sstate = mktemp('vm-update-supervisor-');
  const pid = spawnDaemon('hermes', 'gateway', 'run', '--no-supervise');
  const pid2 = spawnDaemon('hermes', 'gateway', 'run', '--no-supervise');
  fs.writeFileSync(path.join(sstate, 'status'), `gw-one RUNNING pid ${pid}, uptime 0:02:00\n`);
  fs.writeFileSync(path.join(sstate, 'pid.gw-one'), `${pid}\n`);
  fs.writeFileSync(path.join(sstate, 'next-pid.gw-one'), `${pid2}\n`);
  fs.writeFileSync(path.join(sstate, 'no-relaunch'), 'gw-one\n');
  addSupervisor(bin, marker, sstate);
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin,
    { FAKE_SUPERVISOR_STATE: sstate, ALANS_WAY_VM_GATEWAY_TIMEOUT: '2',
      ...pluginEnv(home, state) }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.gatewayRestarted, true);
  assert.equal(result.gatewayRestartCmd, 'supervisorctl start gw-one');
  const markerText = fs.readFileSync(marker, 'utf8');
  assert.match(markerText, /supervisorctl signal USR1 gw-one/);
  assert.match(markerText, /supervisorctl start gw-one/);
  assert.equal(restarts(), 0);
});

test('a supervisor without the signal verb falls back to supervisorctl restart', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const state = makeHermesState();
  const { restarts } = addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  const sstate = mktemp('vm-update-supervisor-');
  const pid = spawnDaemon('hermes', 'gateway', 'run', '--no-supervise');
  fs.writeFileSync(path.join(sstate, 'status'), `gw-one RUNNING pid ${pid}, uptime 0:02:00\n`);
  fs.writeFileSync(path.join(sstate, 'pid.gw-one'), `${pid}\n`);
  fs.writeFileSync(path.join(sstate, 'signal-fail'), 'gw-one\n');
  addSupervisor(bin, marker, sstate);
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin,
    { FAKE_SUPERVISOR_STATE: sstate, ...pluginEnv(home, state) }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.gatewayRestarted, true);
  assert.equal(result.gatewayRestartCmd, 'supervisorctl restart gw-one');
  const markerText = fs.readFileSync(marker, 'utf8');
  assert.match(markerText, /supervisorctl restart gw-one/);
  assert.doesNotMatch(markerText, /supervisorctl signal/, 'the signal verb itself was never usable');
  assert.equal(restarts(), 0);
});

test('a failed supervisord gateway restart names the working command, not a dead one', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const state = makeHermesState();
  fs.writeFileSync(path.join(state, 'gwfail'), '');
  const { log } = addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  const sstate = mktemp('vm-update-supervisor-');
  const pid = spawnDaemon('hermes', 'gateway', 'run', '--no-supervise');
  fs.writeFileSync(path.join(sstate, 'status'), `gw-one RUNNING pid ${pid}, uptime 0:02:00\n`);
  fs.writeFileSync(path.join(sstate, 'pid.gw-one'), `${pid}\n`);
  fs.writeFileSync(path.join(sstate, 'signal-fail'), 'gw-one\n');
  fs.writeFileSync(path.join(sstate, 'restart-fail'), 'gw-one\n');
  addSupervisor(bin, marker, sstate);
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin,
    { FAKE_SUPERVISOR_STATE: sstate, ...pluginEnv(home, state) }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.gatewayRestarted, false);
  assert.equal(result.gatewayRestartCmd, 'supervisorctl restart gw-one');
  assert.match(res.stdout, /on the VM run: supervisorctl restart gw-one/);
  assert.doesNotMatch(res.stdout, /on the VM run: hermes gateway restart/);
  assert.match(log(), /hermes -p default gateway restart/, 'hermes gateway restart stays the last resort');
});

test('a stale supervisor conf does not win on a host with a live systemd', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  // No systemd-state file: the fake systemctl answers "running".
  const sstate = mktemp('vm-update-supervisor-');
  fs.writeFileSync(path.join(sstate, 'status'), 'web RUNNING pid 1, uptime 9:09:09\n');
  fs.writeFileSync(path.join(sstate, 'pid.web'), '1\n');
  addSupervisor(bin, marker, sstate);
  const confdir = mktemp('vm-update-confd-');
  fs.writeFileSync(path.join(confdir, 'leftover.conf'),
    '[program:browser-svc]\ncommand=/usr/bin/node /opt/x/vps-browser-host.cjs serve\n');
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, {
    FAKE_SUPERVISOR_STATE: sstate,
    ALANS_WAY_VM_SUPERVISOR_CONFS: `${confdir}/*.conf`,
    ...pluginEnv(makeHermesHome(), mktemp('vm-update-hermes-state-')),
  }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.restarted, true);
  const markerText = fs.readFileSync(marker, 'utf8');
  assert.match(markerText, /systemctl --user restart hermes-alans-way-browser\.service/);
  assert.doesNotMatch(markerText, /supervisorctl restart/, 'a leftover conf must not start a duplicate service');
});

test('a supervisor socket that needs root is still inspected through sudo -n', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  // A sudo that never asks: it tags the child so the fake supervisorctl can
  // tell a privileged call from a plain one.
  fs.writeFileSync(path.join(bin, 'sudo'), '#!/bin/sh\n[ "$1" = "-n" ] && shift\nexport FAKE_SUDO=1\nexec "$@"\n', { mode: 0o755 });
  const sstate = mktemp('vm-update-supervisor-');
  const pid = spawnDaemon('vps-browser-host.cjs', 'serve');
  fs.writeFileSync(path.join(sstate, 'status'), `broker-svc RUNNING pid ${pid}, uptime 0:01:00\n`);
  fs.writeFileSync(path.join(sstate, 'pid.broker-svc'), `${pid}\n`);
  addSupervisor(bin, marker, sstate, true);
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin,
    { FAKE_SUPERVISOR_STATE: sstate, ...pluginEnv(makeHermesHome(), mktemp('vm-update-hermes-state-')) }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.restarted, true);
  assert.match(fs.readFileSync(marker, 'utf8'), /supervisorctl restart broker-svc/);
});

test('a program still starting resolves by its pid on a sudo-capable socket', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  fs.writeFileSync(path.join(bin, 'sudo'), '#!/bin/sh\n[ "$1" = "-n" ] && shift\nexec "$@"\n', { mode: 0o755 });
  const sstate = mktemp('vm-update-supervisor-');
  // STARTING has a live pid but `supervisorctl pid` still exits nonzero for
  // it; the EXITED entry keeps `status` failing too, so both answers come
  // from calls whose exit status says failure while the output is valid.
  const pid = spawnDaemon('vps-browser-host.cjs', 'serve');
  fs.writeFileSync(path.join(sstate, 'status'),
    `broker-svc STARTING pid ${pid}, uptime 0:00:01\ncrashed-svc EXITED Oct 07 10:00 PM\n`);
  fs.writeFileSync(path.join(sstate, 'pid.broker-svc'), `${pid}\n`);
  fs.writeFileSync(path.join(sstate, 'pid.crashed-svc'), '0\n');
  addSupervisor(bin, marker, sstate);
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin,
    { FAKE_SUPERVISOR_STATE: sstate, ...pluginEnv(makeHermesHome(), mktemp('vm-update-hermes-state-')) }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.restarted, true);
  assert.match(fs.readFileSync(marker, 'utf8'), /supervisorctl restart broker-svc/);
});

test('a foreign "gateway run" program is never restarted for the agent gateway', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const state = makeHermesState();
  const { restarts } = addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  const sstate = mktemp('vm-update-supervisor-');
  // An unrelated service that merely shares the words "gateway run".
  const pid = spawnDaemon('api-gateway', 'run', '--port', '8800');
  fs.writeFileSync(path.join(sstate, 'status'), `api-gateway RUNNING pid ${pid}, uptime 0:02:00\n`);
  fs.writeFileSync(path.join(sstate, 'pid.api-gateway'), `${pid}\n`);
  addSupervisor(bin, marker, sstate);
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin,
    { FAKE_SUPERVISOR_STATE: sstate, ...pluginEnv(home, state) }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.plugins[0].status, 'updated');
  assert.equal(result.gatewayRestarted, true);
  assert.equal(result.gatewayRestartCmd, 'supervisorctl signal USR1 <program>');
  assert.equal(restarts(), 1, 'the plain hermes gateway restart path runs');
  assert.doesNotMatch(fs.readFileSync(marker, 'utf8'), /supervisorctl restart/, 'an unrelated program is left alone');
});

// --- live-gateway refusals ---------------------------------------------------
// Recent hermes refuses `plugins update` while the profile's gateway runs
// ("Cannot update plugin files while the messaging gateway is running"). The
// updater must drain-stop the gateway, retry only the refused pairs, and
// always start the gateway again.

test('a refused update drain-stops the supervisord gateway, retries it and starts the gateway again', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const state = makeHermesState();
  fs.writeFileSync(path.join(state, 'gwguard'), '');
  const { log, restarts } = addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  addProfile(home, 'alpha');
  addPlugin(home, 'alpha', 'alans-way-computer', '0.5.0');
  const sstate = mktemp('vm-update-supervisor-');
  const pid = spawnDaemon('hermes', 'gateway', 'run', '--no-supervise');
  const pid2 = spawnDaemon('hermes', 'gateway', 'run', '--no-supervise');
  // Padded status columns, like real supervisorctl output.
  fs.writeFileSync(path.join(sstate, 'status'), `gw-one                          RUNNING   pid ${pid}, uptime 0:02:00\n`);
  fs.writeFileSync(path.join(sstate, 'pid.gw-one'), `${pid}\n`);
  fs.writeFileSync(path.join(sstate, 'next-pid.gw-one'), `${pid2}\n`);
  addSupervisor(bin, marker, sstate);
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, {
    FAKE_SUPERVISOR_STATE: sstate, FAKE_SVC_LOG: marker,
    ALANS_WAY_VM_SUPERVISOR_CONFS: `${mktemp('vm-update-confd-')}/*.conf`,
    ...pluginEnv(home, state),
  }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(result.plugins.map((p) => [p.profile, p.name, p.status, p.after]), [
    ['default', 'alans-way', 'updated', '0.6.2'],
    ['alpha', 'alans-way-computer', 'updated', '0.6.2'],
  ]);
  assert.equal(result.gatewayRestarted, true);
  assert.equal(restarts(), 0, 'no hermes gateway restart on a supervisord guest');
  assert.doesNotMatch(log(), /gateway restart/);
  const markerText = fs.readFileSync(marker, 'utf8');
  const i = (s) => markerText.indexOf(s);
  const l = (s) => markerText.lastIndexOf(s);
  assert.ok(i('hermes -p alpha plugins update alans-way-computer') > -1, markerText);
  assert.ok(i('signal USR1 gw-one') > i('hermes -p alpha plugins update alans-way-computer'),
    'the drain signal follows the refused first pass');
  assert.ok(i('supervisorctl stop gw-one') > i('signal USR1 gw-one'),
    'a plain stop after the drain so autorestart cannot relaunch it');
  assert.ok(l('hermes -p default plugins update alans-way') > i('supervisorctl stop gw-one'),
    'the retry ran while the gateway was down');
  assert.ok(l('hermes -p alpha plugins update alans-way-computer') > i('supervisorctl stop gw-one'));
  assert.ok(i('supervisorctl start gw-one') > l('hermes -p alpha plugins update alans-way-computer'),
    'the gateway starts after the retries');
  assert.doesNotMatch(markerText, /supervisorctl restart/, 'a drain never escalates to SIGKILL');
});

test('a stopped supervisor program is never started when the refusing gateway runs outside supervisord', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const state = makeHermesState();
  fs.writeFileSync(path.join(state, 'gwguard'), '');
  fs.writeFileSync(path.join(state, 'gwstate'), 'running\n');
  addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  const sstate = mktemp('vm-update-supervisor-');
  fs.writeFileSync(path.join(sstate, 'status'), 'gw-one                          STOPPED   Oct 08 12:00 AM\n');
  fs.writeFileSync(path.join(sstate, 'pid.gw-one'), '0\n');
  addSupervisor(bin, marker, sstate);
  const confd = mktemp('vm-update-confd-');
  fs.writeFileSync(path.join(confd, 'gw.conf'), '[program:gw-one]\ncommand=hermes gateway run --no-supervise\n');
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, {
    FAKE_SUPERVISOR_STATE: sstate, FAKE_SVC_LOG: marker,
    ALANS_WAY_VM_SUPERVISOR_CONFS: `${confd}/*.conf`,
    ...pluginEnv(home, state),
  }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(fs.readFileSync(marker, 'utf8'), /supervisorctl (start|restart) gw-one/,
    'starting a program that was never running would add a second gateway');
  assert.notEqual(result.plugins[0].status, 'updated');
});

test('a run where nothing is refused never stops the gateway', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const state = makeHermesState();
  fs.writeFileSync(path.join(state, 'gwguard'), '');
  const { restarts } = addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  const sstate = mktemp('vm-update-supervisor-');
  fs.writeFileSync(path.join(sstate, 'status'), 'gw-one                          STOPPED   Oct 08 12:00 AM\n');
  fs.writeFileSync(path.join(sstate, 'pid.gw-one'), '0\n');
  addSupervisor(bin, marker, sstate);
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, {
    FAKE_SUPERVISOR_STATE: sstate, FAKE_SVC_LOG: marker,
    ALANS_WAY_VM_SUPERVISOR_CONFS: `${mktemp('vm-update-confd-')}/*.conf`,
    ...pluginEnv(home, state),
  }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.plugins[0].status, 'updated');
  assert.equal(result.gatewayRestarted, true);
  assert.equal(restarts(), 1, 'the usual drain-restart still happens through hermes');
  const markerText = fs.readFileSync(marker, 'utf8');
  assert.doesNotMatch(markerText, /supervisorctl stop|supervisorctl signal/,
    'no drain-stop when nothing was refused');
  assert.doesNotMatch(markerText, /supervisorctl start/);
});

test('the gateway is started again even when the retried update fails', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const state = makeHermesState();
  fs.writeFileSync(path.join(state, 'gwguard'), '');
  fs.writeFileSync(path.join(state, 'mode.default.alans-way'), 'fail');
  addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  const sstate = mktemp('vm-update-supervisor-');
  const pid = spawnDaemon('hermes', 'gateway', 'run', '--no-supervise');
  const pid2 = spawnDaemon('hermes', 'gateway', 'run', '--no-supervise');
  fs.writeFileSync(path.join(sstate, 'status'), `gw-one                          RUNNING   pid ${pid}, uptime 0:02:00\n`);
  fs.writeFileSync(path.join(sstate, 'pid.gw-one'), `${pid}\n`);
  fs.writeFileSync(path.join(sstate, 'next-pid.gw-one'), `${pid2}\n`);
  addSupervisor(bin, marker, sstate);
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, {
    FAKE_SUPERVISOR_STATE: sstate, FAKE_SVC_LOG: marker,
    ALANS_WAY_VM_SUPERVISOR_CONFS: `${mktemp('vm-update-confd-')}/*.conf`,
    ...pluginEnv(home, state),
  }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.plugins[0].status, 'failed');
  assert.match(result.plugins[0].error, /registry unreachable/);
  assert.equal(result.gatewayRestarted, true, 'the gateway is never left stopped');
  const markerText = fs.readFileSync(marker, 'utf8');
  assert.match(markerText, /supervisorctl stop gw-one/);
  assert.match(markerText, /supervisorctl start gw-one/);
});

test('a still-refused update reports blocked and keeps the whole refusal text', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const state = makeHermesState();
  fs.writeFileSync(path.join(state, 'gwguard'), '');
  addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  const sstate = mktemp('vm-update-supervisor-');
  // A second live gateway keeps hermes refusing after gw-one goes down.
  const pid = spawnDaemon('hermes', 'gateway', 'run', '--no-supervise');
  const pid2 = spawnDaemon('hermes', 'gateway', 'run', '--no-supervise');
  const other = spawnDaemon('hermes', 'gateway', 'run', '--no-supervise');
  fs.writeFileSync(path.join(sstate, 'status'),
    `gw-one                          RUNNING   pid ${pid}, uptime 0:02:00\ngw-two                          RUNNING   pid ${other}, uptime 0:02:00\n`);
  fs.writeFileSync(path.join(sstate, 'pid.gw-one'), `${pid}\n`);
  fs.writeFileSync(path.join(sstate, 'next-pid.gw-one'), `${pid2}\n`);
  fs.writeFileSync(path.join(sstate, 'pid.gw-two'), `${other}\n`);
  addSupervisor(bin, marker, sstate);
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, {
    FAKE_SUPERVISOR_STATE: sstate, FAKE_SVC_LOG: marker,
    ALANS_WAY_VM_SUPERVISOR_CONFS: `${mktemp('vm-update-confd-')}/*.conf`,
    ...pluginEnv(home, state),
  }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.plugins[0].status, 'blocked');
  assert.match(result.plugins[0].error, /Cannot update plugin files while the messaging gateway is running/,
    'the refusal sentence survives instead of a tail-cut fragment');
  assert.match(result.plugins[0].error, /allow-live-gateway/, 'the whole message is kept');
  assert.equal(result.gatewayRestarted, true);
  const markerText = fs.readFileSync(marker, 'utf8');
  assert.match(markerText, /signal USR1 gw-one/);
  assert.doesNotMatch(markerText, /signal USR1 gw-two/, 'only the resolved program is drained');
  assert.match(markerText, /supervisorctl start gw-one/);
});

test('a refused update on a systemd guest stops and starts the hermes-gateway unit', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  // No systemd-state file: the fake systemctl answers "running".
  const state = makeHermesState();
  fs.writeFileSync(path.join(state, 'gwguard'), '');
  fs.writeFileSync(path.join(state, 'gwstate'), 'running\n');
  addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, {
    FAKE_SVC_LOG: marker, ...pluginEnv(home, state),
  }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.plugins[0].status, 'updated');
  assert.equal(result.plugins[0].after, '0.6.2');
  assert.equal(result.gatewayRestarted, true);
  const markerText = fs.readFileSync(marker, 'utf8');
  assert.ok(markerText.indexOf('stop hermes-gateway') > markerText.indexOf('plugins update alans-way'));
  assert.ok(markerText.lastIndexOf('plugins update alans-way') > markerText.indexOf('stop hermes-gateway'));
  assert.ok(markerText.indexOf('start hermes-gateway') > markerText.lastIndexOf('plugins update alans-way'));
});

test('an inactive hermes-gateway unit is never claimed when the live gateway runs outside it', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'inactive-units'), 'hermes-gateway\n');
  const state = makeHermesState();
  fs.writeFileSync(path.join(state, 'gwguard'), '');
  fs.writeFileSync(path.join(state, 'gwstate'), 'running\n');
  addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  fs.writeFileSync(path.join(home, 'gateway.pid'), JSON.stringify({ pid: process.pid }));
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, {
    FAKE_SVC_LOG: marker, ...pluginEnv(home, state),
  }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.plugins[0].status, 'updated');
  const markerText = fs.readFileSync(marker, 'utf8');
  assert.doesNotMatch(markerText, /systemctl (--user )?(stop|start) hermes-gateway/,
    'starting the inactive unit would add a second gateway');
  assert.match(markerText, /gateway stop/);
  assert.match(markerText, /gateway start/);
});

test('the system unit that was stopped is the one started, not a stale user unit', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'inactive-user-units'), 'hermes-gateway\n');
  fs.writeFileSync(path.join(bin, 'sudo-ok'), '');
  const state = makeHermesState();
  fs.writeFileSync(path.join(state, 'gwguard'), '');
  fs.writeFileSync(path.join(state, 'gwstate'), 'running\n');
  addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, {
    FAKE_SVC_LOG: marker, ...pluginEnv(home, state),
  }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.plugins[0].status, 'updated');
  const markerText = fs.readFileSync(marker, 'utf8');
  assert.match(markerText, /^systemctl stop hermes-gateway$/m);
  assert.match(markerText, /^systemctl start hermes-gateway$/m);
  assert.doesNotMatch(markerText, /systemctl --user start hermes-gateway/);
});

test('a refused update with no service manager goes through hermes gateway stop and start', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const state = makeHermesState();
  fs.writeFileSync(path.join(state, 'gwguard'), '');
  fs.writeFileSync(path.join(state, 'gwstate'), 'running\n');
  const { log } = addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  fs.writeFileSync(path.join(home, 'gateway.pid'), JSON.stringify({ pid: process.pid }));
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, {
    ...pluginEnv(home, state),
  }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.plugins[0].status, 'updated');
  assert.equal(result.gatewayRestarted, true);
  const calls = log();
  assert.ok(calls.indexOf('plugins update alans-way') < calls.indexOf('gateway stop'), calls);
  assert.ok(calls.indexOf('gateway stop') < calls.lastIndexOf('plugins update alans-way'), calls);
  assert.ok(calls.lastIndexOf('plugins update alans-way') < calls.indexOf('gateway start'), calls);
  assert.doesNotMatch(fs.readFileSync(marker, 'utf8'), /supervisorctl/);
});

test('gateway stop --all preserves and restarts only live standalone named profiles', async () => {
  const checkout = makeCheckout(remote);
  const { bin } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const state = makeHermesState();
  fs.writeFileSync(path.join(state, 'gwguard'), '');
  fs.writeFileSync(path.join(state, 'gwstate'), 'running\n');
  fs.writeFileSync(path.join(state, 'gwstate.work'), 'running\n');
  fs.writeFileSync(path.join(state, 'stop-all'), '');
  const { log } = addHermes(bin, state);
  const home = makeHermesHome();
  addProfile(home, 'work');
  addPlugin(home, 'work', 'alans-way', '0.6.1');
  addProfile(home, 'idle');
  fs.writeFileSync(path.join(home, 'gateway.pid'), JSON.stringify({ pid: process.pid }));
  fs.writeFileSync(path.join(home, 'profiles', 'work', 'gateway.pid'), JSON.stringify({ pid: process.pid }));
  const deadPid = 999999;
  assert.notEqual(spawnSync('ps', ['-p', String(deadPid)]).status, 0, 'the idle fixture pid must not be live');
  fs.writeFileSync(path.join(home, 'profiles', 'idle', 'gateway.pid'), `${deadPid}\n`);
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, pluginEnv(home, state)));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.plugins[0].status, 'updated');
  assert.equal(result.gatewayRestarted, true);
  const calls = log().trim().split('\n');
  const retry = calls.lastIndexOf('hermes -p work plugins update alans-way');
  assert.ok(calls.indexOf('hermes -p default gateway stop --all') < retry, calls.join('\n'));
  assert.ok(!calls.includes('hermes -p work gateway stop'), 'the atomic stop replaces per-profile stops');
  assert.ok(calls.indexOf('hermes -p default gateway start') > retry, calls.join('\n'));
  assert.ok(calls.indexOf('hermes -p work gateway start') > retry, calls.join('\n'));
  assert.ok(!calls.includes('hermes -p idle gateway start'), 'a dead pid is not restored');
});

test('Hermes without stop --all stops and restores every running profile explicitly', async () => {
  const checkout = makeCheckout(remote);
  const { bin } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const state = makeHermesState();
  fs.writeFileSync(path.join(state, 'gwguard'), '');
  fs.writeFileSync(path.join(state, 'gwstate'), 'running\n');
  fs.writeFileSync(path.join(state, 'gwstate.work'), 'running\n');
  const { log } = addHermes(bin, state);
  const home = makeHermesHome();
  addProfile(home, 'work');
  addPlugin(home, 'work', 'alans-way', '0.6.1');
  fs.writeFileSync(path.join(home, 'gateway.pid'), `${process.pid}\n`);
  fs.writeFileSync(path.join(home, 'profiles', 'work', 'gateway.pid'), `${process.pid}\n`);
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, pluginEnv(home, state)));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.plugins[0].status, 'updated');
  assert.equal(result.gatewayRestarted, true);
  const calls = log().trim().split('\n');
  const retry = calls.lastIndexOf('hermes -p work plugins update alans-way');
  assert.ok(calls.indexOf('hermes -p default gateway stop') < retry, calls.join('\n'));
  assert.ok(calls.indexOf('hermes -p work gateway stop') < retry, calls.join('\n'));
  assert.ok(calls.indexOf('hermes -p default gateway start') > retry, calls.join('\n'));
  assert.ok(calls.indexOf('hermes -p work gateway start') > retry, calls.join('\n'));
  assert.ok(!calls.some(call => call.endsWith('gateway stop --all')), 'unsupported --all is never invoked');
});

test('a failed named-profile gateway start is reported without claiming a restart', async () => {
  const checkout = makeCheckout(remote);
  const { bin } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const state = makeHermesState();
  fs.writeFileSync(path.join(state, 'gwguard'), '');
  fs.writeFileSync(path.join(state, 'gwstate.work'), 'running\n');
  fs.writeFileSync(path.join(state, 'stop-all'), '');
  fs.writeFileSync(path.join(state, 'startfail.work'), '');
  const { log } = addHermes(bin, state);
  const home = makeHermesHome();
  addProfile(home, 'work');
  addPlugin(home, 'work', 'alans-way', '0.6.1');
  fs.writeFileSync(path.join(home, 'profiles', 'work', 'gateway.pid'), JSON.stringify({ pid: process.pid }));
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, pluginEnv(home, state)));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.plugins[0].status, 'updated');
  assert.equal(result.gatewayRestarted, false);
  assert.equal(result.gatewayRestartCmd, 'hermes -p work gateway start',
    'the result names the exact named-profile command the dialog shows');
  assert.match(res.stdout, /could not start a named gateway; on the VM run: hermes -p work gateway start/);
  assert.doesNotMatch(log(), /gateway restart/, 'a default restart cannot recover the named standalone gateway');
});

test('a failed named-profile gateway start under supervisord shows recovery despite the managed restart', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const state = makeHermesState();
  fs.writeFileSync(path.join(state, 'gwguard'), '');
  fs.writeFileSync(path.join(state, 'gwstate.work'), 'running\n');
  fs.writeFileSync(path.join(state, 'startfail.work'), '');
  const { log } = addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  addProfile(home, 'work');
  addPlugin(home, 'work', 'alans-way', '0.6.1');
  fs.writeFileSync(path.join(home, 'profiles', 'work', 'gateway.pid'), JSON.stringify({ pid: process.pid }));
  const sstate = mktemp('vm-update-supervisor-');
  const pid = spawnDaemon('hermes', 'gateway', 'run', '--no-supervise');
  const pid2 = spawnDaemon('hermes', 'gateway', 'run', '--no-supervise');
  fs.writeFileSync(path.join(sstate, 'status'), `gw-one                          RUNNING   pid ${pid}, uptime 0:02:00\n`);
  fs.writeFileSync(path.join(sstate, 'pid.gw-one'), `${pid}\n`);
  fs.writeFileSync(path.join(sstate, 'next-pid.gw-one'), `${pid2}\n`);
  addSupervisor(bin, marker, sstate);
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, {
    FAKE_SUPERVISOR_STATE: sstate, FAKE_SVC_LOG: marker,
    ALANS_WAY_VM_SUPERVISOR_CONFS: `${mktemp('vm-update-confd-')}/*.conf`,
    ...pluginEnv(home, state),
  }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(result.plugins.map((p) => [p.profile, p.name, p.status]), [
    ['default', 'alans-way', 'updated'],
    ['work', 'alans-way', 'updated'],
  ], 'both refused updates ran while the gateways were down');
  assert.deepEqual(vmPluginLines(result).at(-1), {
    text: 'Your agent needs a restart to load the new plugin. On your server, run: hermes -p work gateway start',
    tone: 'warn',
  }, 'the dialog displays recovery for the named gateway that stayed down');
  assert.equal(result.gatewayRestarted, false, 'every previously live gateway must recover');
  assert.equal(result.gatewayRestartCmd, 'hermes -p work gateway start',
    'the failed named-profile start keeps its exact remediation');
  assert.match(res.stdout, /could not start a named gateway; on the VM run: hermes -p work gateway start/);
  const markerText = fs.readFileSync(marker, 'utf8');
  assert.ok(markerText.includes('supervisorctl start gw-one'), 'the managed gateway came back up');
  assert.ok(markerText.includes('hermes -p work gateway start'), 'the named start was attempted');
  const drains = markerText.split('\n').filter((line) => line.includes('signal USR1 gw-one'));
  assert.equal(drains.length, 1, 'the only drain is the pre-stop one; the bounce restart is not followed by another');
  assert.ok(!markerText.includes('supervisorctl restart gw-one'), 'the restart fallback does not run for a managed gateway that came back');
  assert.doesNotMatch(log(), /gateway restart/, 'a default restart cannot recover the named standalone gateway');
});

test('a failed named-profile gateway start under systemd shows recovery despite the unit restart', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  // No systemd-state file: the fake systemctl answers "running" and the
  // hermes-gateway unit is active.
  const state = makeHermesState();
  fs.writeFileSync(path.join(state, 'gwguard'), '');
  fs.writeFileSync(path.join(state, 'gwstate'), 'running\n');
  fs.writeFileSync(path.join(state, 'gwstate.work'), 'running\n');
  fs.writeFileSync(path.join(state, 'startfail.work'), '');
  const { log } = addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  addProfile(home, 'work');
  addPlugin(home, 'work', 'alans-way', '0.6.1');
  fs.writeFileSync(path.join(home, 'profiles', 'work', 'gateway.pid'), JSON.stringify({ pid: process.pid }));
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, {
    FAKE_SVC_LOG: marker, ...pluginEnv(home, state),
  }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(result.plugins.map((p) => [p.profile, p.name, p.status]), [
    ['default', 'alans-way', 'updated'],
    ['work', 'alans-way', 'updated'],
  ], 'both refused updates ran while the gateways were down');
  assert.deepEqual(vmPluginLines(result).at(-1), {
    text: 'Your agent needs a restart to load the new plugin. On your server, run: hermes -p work gateway start',
    tone: 'warn',
  }, 'the dialog displays recovery for the named gateway that stayed down');
  assert.equal(result.gatewayRestarted, false, 'every previously live gateway must recover');
  assert.equal(result.gatewayRestartCmd, 'hermes -p work gateway start',
    'the failed named-profile start keeps its exact remediation');
  assert.match(res.stdout, /could not start a named gateway; on the VM run: hermes -p work gateway start/);
  const markerText = fs.readFileSync(marker, 'utf8');
  assert.ok(markerText.includes('systemctl --user start hermes-gateway'), 'the unit came back up');
  assert.ok(markerText.includes('hermes -p work gateway start'), 'the named start was attempted');
  assert.doesNotMatch(log(), /gateway restart/, 'a default restart cannot recover the named standalone gateway');
});

test('a failed default gateway start still falls back to gateway restart', async () => {
  const checkout = makeCheckout(remote);
  const { bin } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const state = makeHermesState();
  fs.writeFileSync(path.join(state, 'gwguard'), '');
  fs.writeFileSync(path.join(state, 'gwstate'), 'running\n');
  fs.writeFileSync(path.join(state, 'startfail.default'), '');
  const { log } = addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  fs.writeFileSync(path.join(home, 'gateway.pid'), JSON.stringify({ pid: process.pid }));
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, pluginEnv(home, state)));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.plugins[0].status, 'updated');
  assert.equal(result.gatewayRestarted, true);
  assert.match(log(), /gateway restart/, 'the restart fallback still covers the default profile');
});

for (const namedFails of [true, false]) {
  test(`a successful default restart fallback ${namedFails ? 'preserves named failure and recovery instructions' : 'reports success when the named gateway recovered'}`, async () => {
    const checkout = makeCheckout(remote);
    const { bin } = makeBin();
    fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
    const state = makeHermesState();
    fs.writeFileSync(path.join(state, 'gwguard'), '');
    fs.writeFileSync(path.join(state, 'gwstate'), 'running\n');
    fs.writeFileSync(path.join(state, 'gwstate.work'), 'running\n');
    fs.writeFileSync(path.join(state, 'startfail.default'), '');
    if (namedFails) fs.writeFileSync(path.join(state, 'startfail.work'), '');
    const { log } = addHermes(bin, state);
    const home = makeHermesHome();
    addPlugin(home, 'default', 'alans-way', '0.6.1');
    addProfile(home, 'work');
    addPlugin(home, 'work', 'alans-way', '0.6.1');
    addProfile(home, 'idle');
    fs.writeFileSync(path.join(home, 'gateway.pid'), JSON.stringify({ pid: process.pid }));
    fs.writeFileSync(path.join(home, 'profiles', 'work', 'gateway.pid'), JSON.stringify({ pid: process.pid }));
    const port = await makeStatus({ version: '0.3.2', busy: false });
    const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, pluginEnv(home, state)));
    const result = lastJson(res);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(result.plugins.every((p) => p.status === 'updated'));
    assert.match(log(), /hermes -p default gateway restart/, 'the default fallback succeeds');
    assert.equal(result.gatewayRestarted, !namedFails, 'success depends on both previously live gateways');
    assert.equal(fs.readFileSync(path.join(state, 'gwstate.work'), 'utf8').trim(), namedFails ? 'stopped' : 'running');
    if (namedFails) {
      assert.equal(result.gatewayRestartCmd, 'hermes gateway start; hermes -p work gateway start');
      assert.deepEqual(vmPluginLines(result).at(-1), {
        text: 'Your agent needs a restart to load the new plugin. On your server, run: hermes gateway start; hermes -p work gateway start',
        tone: 'warn',
      });
    } else {
      assert.ok(vmPluginLines(result).every((line) => line.tone === 'ok'));
    }
    assert.doesNotMatch(log(), /hermes -p idle gateway start/, 'the idle profile is never started');
  });
}

test('a gateway that was not running is never started after the refused retries', async () => {
  const checkout = makeCheckout(remote);
  const { bin } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const state = makeHermesState();
  fs.writeFileSync(path.join(state, 'gwguard'), '');
  // Only the named profile's gateway is running; the default's is down, so a
  // blind `hermes gateway start` would grow a second bot.
  fs.writeFileSync(path.join(state, 'gwstate.work'), 'running\n');
  fs.writeFileSync(path.join(state, 'stop-all'), '');
  const { log } = addHermes(bin, state);
  const home = makeHermesHome();
  addProfile(home, 'work');
  addPlugin(home, 'work', 'alans-way', '0.6.1');
  fs.writeFileSync(path.join(home, 'profiles', 'work', 'gateway.pid'), JSON.stringify({ pid: process.pid }));
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, pluginEnv(home, state)));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.plugins[0].status, 'updated');
  assert.equal(result.gatewayRestarted, true);
  const calls = log().trim().split('\n');
  const retry = calls.lastIndexOf('hermes -p work plugins update alans-way');
  assert.ok(calls.indexOf('hermes -p work gateway start') > retry, calls.join('\n'),
    'the named gateway that ran comes back up');
  assert.ok(!calls.includes('hermes -p default gateway start'), calls.join('\n'),
    'the default gateway was down and is never started');
});

test('a refused update under supervisord stops and restarts standalone named-profile gateways too', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const state = makeHermesState();
  fs.writeFileSync(path.join(state, 'gwguard'), '');
  fs.writeFileSync(path.join(state, 'gwstate.work'), 'running\n');
  const { log } = addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  addProfile(home, 'work');
  addPlugin(home, 'work', 'alans-way', '0.6.1');
  fs.writeFileSync(path.join(home, 'profiles', 'work', 'gateway.pid'), JSON.stringify({ pid: process.pid }));
  const sstate = mktemp('vm-update-supervisor-');
  const pid = spawnDaemon('hermes', 'gateway', 'run', '--no-supervise');
  const pid2 = spawnDaemon('hermes', 'gateway', 'run', '--no-supervise');
  fs.writeFileSync(path.join(sstate, 'status'), `gw-one                          RUNNING   pid ${pid}, uptime 0:02:00\n`);
  fs.writeFileSync(path.join(sstate, 'pid.gw-one'), `${pid}\n`);
  fs.writeFileSync(path.join(sstate, 'next-pid.gw-one'), `${pid2}\n`);
  addSupervisor(bin, marker, sstate);
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, {
    FAKE_SUPERVISOR_STATE: sstate, FAKE_SVC_LOG: marker,
    ALANS_WAY_VM_SUPERVISOR_CONFS: `${mktemp('vm-update-confd-')}/*.conf`,
    ...pluginEnv(home, state),
  }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(result.plugins.map((p) => [p.profile, p.name, p.status]), [
    ['default', 'alans-way', 'updated'],
    ['work', 'alans-way', 'updated'],
  ], 'the standalone named gateway stops so its refused update can run');
  assert.equal(result.gatewayRestarted, true);
  const markerText = fs.readFileSync(marker, 'utf8');
  const i = (s) => markerText.indexOf(s), l = (s) => markerText.lastIndexOf(s);
  assert.ok(i('hermes -p work gateway stop') > i('supervisorctl stop gw-one'),
    'the named gateway is stopped after the program drains');
  assert.ok(l('hermes -p work plugins update alans-way') > i('hermes -p work gateway stop'),
    'the named retry ran while its gateway was down');
  assert.ok(i('hermes -p work gateway start') > l('hermes -p work plugins update alans-way'),
    'the named gateway comes back up after the retries');
  assert.ok(!log().includes('hermes -p default gateway start'),
    'the unmanaged default gateway was down and is never started');
});

test('a refused update on a systemd guest stops and restarts standalone named-profile gateways too', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  // No systemd-state file: the fake systemctl answers "running" and the
  // hermes-gateway unit is active.
  const state = makeHermesState();
  fs.writeFileSync(path.join(state, 'gwguard'), '');
  fs.writeFileSync(path.join(state, 'gwstate'), 'running\n');
  fs.writeFileSync(path.join(state, 'gwstate.work'), 'running\n');
  const { log } = addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  addProfile(home, 'work');
  addPlugin(home, 'work', 'alans-way', '0.6.1');
  fs.writeFileSync(path.join(home, 'profiles', 'work', 'gateway.pid'), JSON.stringify({ pid: process.pid }));
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, {
    FAKE_SVC_LOG: marker, ...pluginEnv(home, state),
  }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(result.plugins.map((p) => [p.profile, p.name, p.status]), [
    ['default', 'alans-way', 'updated'],
    ['work', 'alans-way', 'updated'],
  ], 'the standalone named gateway stops so its refused update can run');
  assert.equal(result.gatewayRestarted, true);
  const markerText = fs.readFileSync(marker, 'utf8');
  const i = (s) => markerText.indexOf(s), l = (s) => markerText.lastIndexOf(s);
  assert.ok(i('hermes -p work gateway stop') > i('systemctl --user stop hermes-gateway'),
    'the named gateway is stopped after the unit');
  assert.ok(l('hermes -p work plugins update alans-way') > i('hermes -p work gateway stop'),
    'the named retry ran while its gateway was down');
  assert.ok(i('hermes -p work gateway start') > l('hermes -p work plugins update alans-way'),
    'the named gateway comes back up after the retries');
  assert.ok(i('systemctl --user start hermes-gateway') > l('hermes -p work plugins update alans-way'),
    'the unit comes back up after the retries');
  assert.ok(!log().includes('hermes -p default gateway start'),
    'the managed default gateway comes up through its unit, not a hermes start');
});

test('a gateway still draining when the wait ends is left running and the pair reports blocked', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const state = makeHermesState();
  fs.writeFileSync(path.join(state, 'gwguard'), '');
  addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  const sstate = mktemp('vm-update-supervisor-');
  const pid = spawnDaemon('hermes', 'gateway', 'run', '--no-supervise');
  fs.writeFileSync(path.join(sstate, 'status'), `gw-one                          RUNNING   pid ${pid}, uptime 0:02:00\n`);
  fs.writeFileSync(path.join(sstate, 'pid.gw-one'), `${pid}\n`);
  // USR1 lands but the drain never finishes inside the wait window.
  fs.writeFileSync(path.join(sstate, 'drain-hold'), 'gw-one\n');
  addSupervisor(bin, marker, sstate);
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, {
    FAKE_SUPERVISOR_STATE: sstate, FAKE_SVC_LOG: marker,
    ALANS_WAY_VM_GATEWAY_TIMEOUT: '2',
    ALANS_WAY_VM_SUPERVISOR_CONFS: `${mktemp('vm-update-confd-')}/*.conf`,
    ...pluginEnv(home, state),
  }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.plugins[0].status, 'blocked');
  assert.match(result.plugins[0].error, /Cannot update plugin files while the messaging gateway is running/);
  assert.equal(result.gatewayRestarted, false);
  const markerText = fs.readFileSync(marker, 'utf8');
  assert.match(markerText, /signal USR1 gw-one/);
  assert.doesNotMatch(markerText, /supervisorctl stop gw-one/,
    'a mid-drain gateway is never stopped (stop would escalate to SIGKILL)');
  assert.doesNotMatch(markerText, /supervisorctl start gw-one/, 'the gateway was never down');
  assert.equal(fs.readFileSync(path.join(sstate, 'pid.gw-one'), 'utf8').trim(), String(pid),
    'the pre-drain process still owns the program');
});

test('a supervisor without the signal verb leaves the live gateway alone and reports blocked', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const state = makeHermesState();
  fs.writeFileSync(path.join(state, 'gwguard'), '');
  addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  const sstate = mktemp('vm-update-supervisor-');
  const pid = spawnDaemon('hermes', 'gateway', 'run', '--no-supervise');
  fs.writeFileSync(path.join(sstate, 'status'), `gw-one                          RUNNING   pid ${pid}, uptime 0:02:00\n`);
  fs.writeFileSync(path.join(sstate, 'pid.gw-one'), `${pid}\n`);
  fs.writeFileSync(path.join(sstate, 'signal-fail'), 'gw-one\n');
  addSupervisor(bin, marker, sstate);
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, {
    FAKE_SUPERVISOR_STATE: sstate, FAKE_SVC_LOG: marker,
    ALANS_WAY_VM_SUPERVISOR_CONFS: `${mktemp('vm-update-confd-')}/*.conf`,
    ...pluginEnv(home, state),
  }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.plugins[0].status, 'blocked');
  assert.equal(result.gatewayRestarted, false);
  assert.doesNotMatch(fs.readFileSync(marker, 'utf8'), /supervisorctl (stop|start) gw-one/,
    'the still-running pre-drain pid is never stopped');
});

test('a systemd guest without a hermes-gateway unit falls back to hermes gateway stop', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  // No systemd-state file: the fake systemctl answers "running", but the
  // hermes-gateway unit does not exist on this host.
  fs.writeFileSync(path.join(bin, 'missing-units'), 'hermes-gateway\n');
  const state = makeHermesState();
  fs.writeFileSync(path.join(state, 'gwguard'), '');
  fs.writeFileSync(path.join(state, 'gwstate'), 'running\n');
  addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  fs.writeFileSync(path.join(home, 'gateway.pid'), JSON.stringify({ pid: process.pid }));
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, {
    FAKE_SVC_LOG: marker, ...pluginEnv(home, state),
  }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.plugins[0].status, 'updated');
  assert.equal(result.plugins[0].after, '0.6.2');
  assert.equal(result.gatewayRestarted, true);
  const markerText = fs.readFileSync(marker, 'utf8');
  const i = (s) => markerText.indexOf(s), l = (s) => markerText.lastIndexOf(s);
  assert.ok(i('is-active --quiet hermes-gateway') > -1, 'the unit was probed first');
  assert.doesNotMatch(markerText, /systemctl (--user )?stop hermes-gateway/, 'a missing unit is never stopped');
  assert.ok(i('hermes -p default gateway stop') > i('is-active --quiet hermes-gateway'),
    'hermes gateway stop is the fallback when the unit does not exist');
  assert.ok(l('hermes -p default plugins update alans-way') > i('hermes -p default gateway stop'),
    'the retry ran while the gateway was down');
  assert.ok(i('hermes -p default gateway start') > l('hermes -p default plugins update alans-way'),
    'the gateway is started again after the retries');
});

test('a supervisor start failure names the sudo variant in the remediation', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'systemd-state'), 'offline\n');
  const state = makeHermesState();
  fs.writeFileSync(path.join(state, 'gwguard'), '');
  addHermes(bin, state);
  const home = makeHermesHome();
  addPlugin(home, 'default', 'alans-way', '0.6.1');
  const sstate = mktemp('vm-update-supervisor-');
  const pid = spawnDaemon('hermes', 'gateway', 'run', '--no-supervise');
  fs.writeFileSync(path.join(sstate, 'status'), `gw-one                          RUNNING   pid ${pid}, uptime 0:02:00\n`);
  fs.writeFileSync(path.join(sstate, 'pid.gw-one'), `${pid}\n`);
  // No next-pid.gw-one: the drain stops the program with no relaunch queued,
  // and the later `start` has nothing to launch, so it fails.
  addSupervisor(bin, marker, sstate);
  const confdir = mktemp('vm-update-confd-');
  fs.writeFileSync(path.join(confdir, 'apps.conf'),
    '[program:gw-one]\ncommand=/usr/bin/hermes gateway run\n');
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const res = await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin, {
    FAKE_SUPERVISOR_STATE: sstate, FAKE_SVC_LOG: marker,
    ALANS_WAY_VM_SUPERVISOR_CONFS: `${confdir}/*.conf`,
    ...pluginEnv(home, state),
  }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.plugins[0].status, 'updated');
  assert.match(res.stdout, /on the VM run: supervisorctl start gw-one \(or: sudo supervisorctl start gw-one\)/);
  assert.equal(result.gatewayRestarted, true, 'the tail drain-restart path recovers it');
});

// A read-only hermes for --doctor. Per profile P:
//   $STATE/updates.P.json  what `plugins check-updates --json` prints ("[]" when absent)
//   $STATE/backend.P       what `config get computer_use.backend` prints
//   $STATE/noise           when present, a warning line with brackets comes before the JSON
// Every call is logged; any other call fails, so a mutating call shows up.
const DOCTOR_HERMES = `#!/bin/sh
STATE="$FAKE_HERMES_STATE"
P=default
if [ "\${1:-}" = "-p" ]; then P="$2"; shift 2; fi
printf 'hermes -p %s %s\\n' "$P" "$*" >> "$STATE/hermes.log"
if [ "$1 $2 $3" = "plugins check-updates --json" ]; then
  [ -f "$STATE/noise" ] && echo 'warning: [catalog] cache is 3 days old'
  cat "$STATE/updates.$P.json" 2>/dev/null || echo '[]'
  exit 0
fi
if [ "$1 $2 $3" = "config get computer_use.backend" ]; then cat "$STATE/backend.$P" 2>/dev/null; exit 0; fi
echo "unexpected call: $*"; exit 2
`;
// A setup.sh at $HOME/alans-way-agents (HOME is the data dir in envFor) that
// prints the given lines and records its arguments.
function addSetupScript(homeDir, lines, exitCode = 0) {
  const dir = path.join(homeDir, 'alans-way-agents');
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'calls.log');
  fs.writeFileSync(path.join(dir, 'setup.sh'),
    `#!/bin/sh\necho "$@" >> "${log}"\n${lines.map((line) => `echo '${line}'`).join('\n')}\nexit ${exitCode}\n`, { mode: 0o755 });
  return () => fs.readFileSync(log, 'utf8');
}
function doctorFixture() {
  const { bin } = makeBin();
  const state = mktemp('vm-doctor-state-');
  fs.writeFileSync(path.join(bin, 'hermes'), DOCTOR_HERMES, { mode: 0o755 });
  const hermesLog = () => (fs.existsSync(path.join(state, 'hermes.log')) ? fs.readFileSync(path.join(state, 'hermes.log'), 'utf8').trim().split('\n') : []);
  return { bin, state, home: makeHermesHome(), hermesLog };
}

test('--doctor reports versions, plugin rows, the newest plugin tag and the setup audit without changing anything', async () => {
  const checkout = makeCheckout(remote);
  const before = git(checkout, 'rev-parse', 'HEAD');
  const { bin, state, home, hermesLog } = doctorFixture();
  addPlugin(home, 'default', 'alans-way', '0.6.0', {
    catalog: { name: 'alans-way', pin: 'bbb222', sha: 'bbb222' }, pinned: true, revision: 'bbb222', source: 'https://example.com/alans-way-agents' });
  addPlugin(home, 'default', 'alans-way-computer', '0.6.0');
  fs.writeFileSync(path.join(state, 'updates.default.json'), JSON.stringify([
    { name: 'alans-way', class: 'catalog', current: 'bbb222', latest: 'ccc333', update_available: true },
    { name: 'alans-way-computer', class: 'manual', current: null, latest: null, update_available: null, reason: 'provenance drift: the dir has no .git' }]));
  fs.writeFileSync(path.join(state, 'backend.default'), 'alans-way-computer\n');
  fs.writeFileSync(path.join(state, 'noise'), '');
  const port = await makeStatus({ version: '0.3.1', busy: false });
  const data = makeDataDir(port);
  const setupCalls = addSetupScript(data, ['  ok   plugin enabled', '  FAIL browser host not running', '  warn no primary route bound'], 1);
  const pluginRemote = git(makePluginClone(), 'config', '--get', 'fixture.fetchUrl').trim();
  const res = await runScript(['--doctor'], envFor(checkout, data, bin, { ...pluginEnv(home, state), ALANS_WAY_VM_PLUGIN_REMOTE: pluginRemote }));
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(lastJson(res), {
    ok: true, version: '0.3.1', hostVersion: '0.3.1', pluginTag: 'v0.6.2', error: '', hostCauses: [],
    verify: { ran: true, fails: ['browser host not running'], warns: ['no primary route bound'] },
    profiles: [{
      profile: 'default', computerBackend: 'alans-way-computer',
      plugins: [
        { name: 'alans-way', version: '0.6.0', class: 'catalog', updateAvailable: true },
        { name: 'alans-way-computer', version: '0.6.0', class: 'manual', updateAvailable: null, reason: 'provenance drift: the dir has no .git' }],
      checked: true,
    }],
  });
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), before, 'the checkout did not move');
  assert.deepEqual(hermesLog(), ['hermes -p default plugins check-updates --json', 'hermes -p default config get computer_use.backend']);
  assert.equal(setupCalls().trim(), `--verify --hermes-home ${home}`);
});

test('--doctor names why the browser host is down: no bot token is a cause until one is set', async () => {
  const checkout = makeCheckout(remote);
  const { bin, state, home } = doctorFixture();
  addPlugin(home, 'default', 'alans-way', '0.6.0');
  const data = makeDataDir(1);
  addSetupScript(data, ['  ok   plugin enabled']);
  const env = envFor(checkout, data, bin, { ...pluginEnv(home, state), ALANS_WAY_VM_PLUGIN_REMOTE: path.join(os.tmpdir(), 'no-such-remote') });
  const down = lastJson(await runScript(['--doctor'], env));
  assert.equal(down.hostVersion, '');
  assert.ok(down.hostCauses.includes('no-bot'), JSON.stringify(down.hostCauses));
  fs.writeFileSync(path.join(home, '.env'), 'TELEGRAM_BOT_TOKEN=123456789:abc\n');
  const withBot = lastJson(await runScript(['--doctor'], env));
  assert.ok(!withBot.hostCauses.includes('no-bot'), JSON.stringify(withBot.hostCauses));
});

test('--doctor reports a profile the time budget does not reach instead of running it', async () => {
  const checkout = makeCheckout(remote);
  const { bin, state, home, hermesLog } = doctorFixture();
  addPlugin(home, 'default', 'alans-way', '0.6.0');
  const port = await makeStatus({ version: '0.3.1', busy: false });
  const data = makeDataDir(port);
  addSetupScript(data, ['  ok   plugin enabled']);
  const res = await runScript(['--doctor'], envFor(checkout, data, bin, {
    ...pluginEnv(home, state), ALANS_WAY_VM_DOCTOR_BUDGET: '0', ALANS_WAY_VM_PLUGIN_REMOTE: path.join(os.tmpdir(), 'no-such-remote') }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.pluginTag, '', 'an unreachable remote gives no tag');
  assert.deepEqual(result.profiles, [{
    profile: 'default', computerBackend: '',
    plugins: [{ name: 'alans-way', version: '0.6.0', class: '', updateAvailable: null }],
    checked: false }]);
  assert.deepEqual(result.verify, { ran: false, reason: 'time' });
  assert.deepEqual(hermesLog(), [], 'hermes was never called');
  assert.equal(fs.existsSync(path.join(data, 'alans-way-agents', 'calls.log')), false, 'setup.sh was never run');
});

test('--doctor without setup.sh says so, and an unset backend printed as None counts as none', async () => {
  const checkout = makeCheckout(remote);
  const { bin, state, home } = doctorFixture();
  addProfile(home, 'alpha');
  addPlugin(home, 'alpha', 'alans-way', '0.6.0');
  fs.writeFileSync(path.join(state, 'backend.alpha'), 'None\n');
  const port = await makeStatus({ version: '0.3.1', busy: false });
  const res = await runScript(['--doctor'], envFor(checkout, makeDataDir(port), bin, {
    ...pluginEnv(home, state), ALANS_WAY_VM_PLUGIN_REMOTE: path.join(os.tmpdir(), 'no-such-remote') }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.profiles.length, 1);
  assert.equal(result.profiles[0].profile, 'alpha');
  assert.equal(result.profiles[0].computerBackend, '');
  assert.equal(result.profiles[0].checked, true);
  assert.deepEqual(result.verify, { ran: false, reason: 'no-setup' });
});

test('--doctor runs the setup audit once per server, after every profile, and reports it at the top level', async () => {
  const checkout = makeCheckout(remote);
  const { bin, state, home, hermesLog } = doctorFixture();
  addPlugin(home, 'default', 'alans-way', '0.6.0');
  addProfile(home, 'work');
  addPlugin(home, 'work', 'alans-way', '0.6.1');
  const port = await makeStatus({ version: '0.3.1', busy: false });
  const data = makeDataDir(port);
  const setupCalls = addSetupScript(data, ['  FAIL work: plugin disabled'], 1);
  fs.writeFileSync(path.join(state, 'updates.work.json'), JSON.stringify([
    { name: 'alans-way', class: 'catalog', current: 'aaa111', latest: null, update_available: null }]));
  const res = await runScript(['--doctor'], envFor(checkout, data, bin, {
    ...pluginEnv(home, state), ALANS_WAY_VM_PLUGIN_REMOTE: path.join(os.tmpdir(), 'no-such-remote') }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(setupCalls().trim().split('\n'), [`--verify --hermes-home ${home}`], 'one audit, no --profile');
  assert.deepEqual(result.profiles.map((p) => [p.profile, p.checked]), [['default', true], ['work', true]]);
  assert.deepEqual(result.verify, { ran: true, fails: ['work: plugin disabled'], warns: [] });
  assert.equal(result.profiles.some((p) => 'verify' in p), false);
  assert.deepEqual(result.profiles[1].plugins, [{ name: 'alans-way', version: '0.6.1', class: 'catalog', updateAvailable: null }],
    'a catalog row hermes could not check stays unknown');
  assert.deepEqual(hermesLog(), ['hermes -p default plugins check-updates --json', 'hermes -p default config get computer_use.backend',
    'hermes -p work plugins check-updates --json', 'hermes -p work config get computer_use.backend']);
});

for (const [label, lines, code, expected] of [
  ['exits 124 (timed out)', ['  ok   plugin enabled'], 124, { ran: false, reason: 'time' }],
  ['exits non-zero without a FAIL line', ['  ok   plugin enabled'], 3, { ran: true, fails: ['setup.sh --verify stopped early (exit 3)'], warns: [] }],
]) {
  test(`--doctor: a setup.sh --verify that ${label} is not reported as a clean pass`, async () => {
    const checkout = makeCheckout(remote);
    const { bin, state, home } = doctorFixture();
    addPlugin(home, 'default', 'alans-way', '0.6.0');
    const port = await makeStatus({ version: '0.3.1', busy: false });
    const data = makeDataDir(port);
    addSetupScript(data, lines, code);
    const res = await runScript(['--doctor'], envFor(checkout, data, bin, {
      ...pluginEnv(home, state), ALANS_WAY_VM_PLUGIN_REMOTE: path.join(os.tmpdir(), 'no-such-remote') }));
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(lastJson(res).verify, expected);
  });
}

test('--doctor on a server with no browser host checkout still reports profiles and plugins', async () => {
  const missing = path.join(os.tmpdir(), 'definitely-missing-checkout');
  const { bin, state, home } = doctorFixture();
  addPlugin(home, 'default', 'alans-way', '0.6.0');
  fs.writeFileSync(path.join(state, 'updates.default.json'), JSON.stringify([
    { name: 'alans-way', class: 'catalog', current: 'bbb222', latest: 'ccc333', update_available: true }]));
  const res = await runScript(['--doctor'], envFor(missing, makeDataDir(9), bin, {
    ...pluginEnv(home, state), ALANS_WAY_VM_PLUGIN_REMOTE: path.join(os.tmpdir(), 'no-such-remote') }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.ok, true);
  assert.equal(result.version, '');
  assert.deepEqual(result.profiles, [{ profile: 'default', computerBackend: '',
    plugins: [{ name: 'alans-way', version: '0.6.0', class: 'catalog', updateAvailable: true }], checked: true }]);
});

test('--doctor runs the setup audit when hermes is missing but setup.sh exists', async () => {
  const checkout = makeCheckout(remote);
  const { bin } = makeBin(); // no hermes on PATH
  const state = mktemp('vm-doctor-state-');
  const home = makeHermesHome();
  const port = await makeStatus({ version: '0.3.1', busy: false });
  const data = makeDataDir(port);
  const setupCalls = addSetupScript(data, ['  FAIL hermes is not installed'], 1);
  const res = await runScript(['--doctor'], envFor(checkout, data, bin, {
    HERMES_HOME: home, FAKE_HERMES_STATE: state, ALANS_WAY_VM_PLUGIN_REMOTE: path.join(os.tmpdir(), 'no-such-remote') }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(result.verify, { ran: true, fails: ['hermes is not installed'], warns: [] });
  assert.equal(setupCalls().trim(), `--verify --hermes-home ${home}`);
});

test('--doctor finds setup.sh in its own repo clone when no profile has the plugin', async () => {
  const checkout = makeCheckout(remote);
  const { bin, state, home } = doctorFixture();
  const port = await makeStatus({ version: '0.3.1', busy: false });
  const data = makeDataDir(port);
  // setup.sh clones its repo to ~/.local/share/alans-way-agents even for a
  // catalog install; $HOME is the data dir in envFor.
  const setupCalls = addSetupScript(path.join(data, '.local', 'share'), ['  FAIL no profile has the alans-way plugin'], 1);
  const res = await runScript(['--doctor'], envFor(checkout, data, bin, {
    ...pluginEnv(home, state), ALANS_WAY_VM_PLUGIN_REMOTE: path.join(os.tmpdir(), 'no-such-remote') }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(result.profiles, []);
  assert.deepEqual(result.verify, { ran: true, fails: ['no profile has the alans-way plugin'], warns: [] });
  assert.equal(setupCalls().trim(), `--verify --hermes-home ${home}`);
});

// A hermes that never answers must not outlive the run's budget on a server
// without GNU timeout (a Mac); `bounded` falls back to a perl alarm there.
test('--doctor bounds a hermes call that hangs', async () => {
  const checkout = makeCheckout(remote);
  const { bin } = makeBin();
  const state = mktemp('vm-doctor-state-');
  const home = makeHermesHome();
  fs.writeFileSync(path.join(bin, 'hermes'), `#!/bin/sh
if [ "\${1:-}" = "-p" ]; then shift 2; fi
if [ "$1 $2 $3" = "plugins check-updates --json" ]; then sleep 300; fi
echo "unexpected call: $*"; exit 2
`, { mode: 0o755 });
  addPlugin(home, 'default', 'alans-way', '0.6.0');
  const port = await makeStatus({ version: '0.3.1', busy: false });
  const start = Date.now();
  const res = await runScript(['--doctor'], envFor(checkout, makeDataDir(port), bin, {
    HERMES_HOME: home, FAKE_HERMES_STATE: state, ALANS_WAY_VM_DOCTOR_BUDGET: '40',
    ALANS_WAY_VM_PLUGIN_REMOTE: path.join(os.tmpdir(), 'no-such-remote') }));
  const result = lastJson(res);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(Date.now() - start < 60000, 'a hung hermes call was bounded by the run budget');
  assert.deepEqual(result.profiles, [{ profile: 'default', computerBackend: '',
    plugins: [{ name: 'alans-way', version: '0.6.0', class: '', updateAvailable: null }], checked: true }]);
});


test('catalog pin and successful no-op retain the CLI reason instead of claiming updated', async () => {
  for (const mode of ['catalog', 'noop']) {
    const home = makeHermesHome(), state = makeHermesState(), { bin } = makeBin();
    const hermes = addHermes(bin, state);
    addPlugin(home, 'default', 'alans-way', '0.7.0');
    fs.writeFileSync(path.join(state, 'mode.default.alans-way'), mode);
    const result = lastJson(await runScript(['--plugins'], envFor('', makeDataDir(9), bin, pluginEnv(home, state))));
    assert.equal(result.ok, true);
    assert.equal(result.plugins[0].after, '0.7.0');
    assert.equal(result.plugins[0].status, 'current');
    assert.match(result.plugins[0].error, mode === 'catalog' ? /already at catalog pin abc123/ : /version unchanged.*Plugin alans-way updated/);
    assert.equal(hermes.restarts(), mode === 'noop' ? 1 : 0, 'preserve restart when Hermes says it applied code, even with an unchanged manifest');
  }
});

test('an exhausted plugin budget records every plugin left unvisited', async () => {
  const home = makeHermesHome(), state = makeHermesState(), { bin } = makeBin();
  addHermes(bin, state);
  addPlugin(home, 'default', 'alans-way', '0.7.0');
  addProfile(home, 'work'); addPlugin(home, 'work', 'alans-way', '0.7.0');
  const result = lastJson(await runScript(['--plugins'], envFor('', makeDataDir(9), bin, { ...pluginEnv(home, state), ALANS_WAY_VM_BUDGET: '0' })));
  assert.equal(result.plugins.length, 2);
  assert.ok(result.plugins.every((p) => p.status === 'skipped' && /time budget/.test(p.error)));
});

test('host local changes are actionable and never discarded', async () => {
  const checkout = makeCheckout(remote), { bin, marker } = makeBin();
  const file = path.join(checkout, 'desktop', 'package.json');
  const contents = JSON.stringify({ name: 'locally edited fixture', version: '0.3.1' });
  fs.writeFileSync(file, contents);
  const result = lastJson(await runScript(['v0.3.2'], envFor(checkout, makeDataDir(9), bin)));
  assert.equal(result.ok, false);
  assert.match(result.error, /1 local change/);
  assert.match(result.error, /desktop\/package.json/);
  assert.match(result.error, /save|commit|stash/i);
  assert.equal(fs.readFileSync(file, 'utf8'), contents);
  assert.equal(git(checkout, 'describe', '--tags').trim(), 'v0.3.1');
  assert.ok(!fs.existsSync(marker), 'no dependencies or services run');
});

test('a host ahead of the requested release is never rolled back', async () => {
  const checkout = makeCheckout(remote, 'v0.3.2'), { bin } = makeBin();
  const result = lastJson(await runScript(['v0.3.1'], envFor(checkout, makeDataDir(9), bin)));
  assert.equal(result.ok, false);
  assert.match(result.error, /not an ancestor.*v0\.3\.1/);
  assert.equal(git(checkout, 'describe', '--tags').trim(), 'v0.3.2');
});

test('a missing host tag retains the actual fetch error with credentials redacted', async () => {
  const checkout = makeCheckout(remote), { bin } = makeBin();
  git(checkout, 'tag', '-d', 'v0.3.2');
  const fakeGit = path.join(bin, 'git-error');
  fs.writeFileSync(fakeGit, `#!/bin/sh\ncase "$*" in *fetch*) echo 'fatal: https://user:secret@example.com/repo unavailable' >&2; exit 1;; esac\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
  const result = lastJson(await runScript(['v0.3.2'], envFor(checkout, makeDataDir(9), bin, { ALANS_WAY_VM_GIT: fakeGit })));
  assert.equal(result.ok, false);
  assert.match(result.error, /unavailable/);
  assert.doesNotMatch(result.error, /user:secret/);
});


test('compact metadata isolates the file source from the next plugin catalog block', async () => {
  const home = makeHermesHome(), state = makeHermesState(), { bin } = makeBin();
  addHermes(bin, state);
  const clone = makePluginClone();
  addPlugin(home, 'default', 'alans-way', '0.6.0', { source: `file://${clone}#alans-way` });
  addPlugin(home, 'default', 'alans-way-computer', '0.6.0', { source: 'https://example.com/catalog', catalog: { pin: 'abc123' } });
  const meta = path.join(home, 'plugins', '.install-metadata.json');
  fs.writeFileSync(meta, JSON.stringify(JSON.parse(fs.readFileSync(meta, 'utf8'))));
  const result = lastJson(await runScript(['--plugins'], envFor('', makeDataDir(9), bin, pluginEnv(home, state))));
  assert.equal(result.plugins[0].repoRef, 'v0.6.2');
  assert.equal(git(clone, 'describe', '--tags').trim(), 'v0.6.2');
  assert.equal(JSON.parse(fs.readFileSync(meta, 'utf8'))['alans-way-computer'].catalog.pin, 'abc123');
});

test('a shallow host with missing tags fetches history and updates forward', async () => {
  const checkout = mktemp('vm-update-shallow-'), { bin } = makeBin();
  execFileSync('git', ['clone', '-q', '--depth=1', '--no-tags', '--branch', 'main', `file://${remote}`, checkout]);
  assert.equal(git(checkout, 'rev-parse', '--is-shallow-repository').trim(), 'true');
  const port = await makeStatus({ version: '0.3.2', busy: false });
  const result = lastJson(await runScript(['v0.3.2'], envFor(checkout, makeDataDir(port), bin)));
  assert.equal(result.ok, true);
  assert.equal(git(checkout, 'rev-parse', '--is-shallow-repository').trim(), 'false');
  assert.equal(git(checkout, 'describe', '--tags').trim(), 'v0.3.2');
});


test('the read-only diagnostic enumerates profiles and clones without secrets or mutations', () => {
  const home = makeHermesHome(), state = makeHermesState(), { bin } = makeBin();
  addHermes(bin, state);
  const clone = makePluginClone(), checkout = makeCheckout(remote);
  addProfile(home, 'Work Profile');
  addPlugin(home, 'default', 'alans-way', '0.7.0', { source: `file://${clone}#alans-way`, ref: 'v0.7.0', token: 'fixture-secret' });
  addPlugin(home, 'Work Profile', 'alans-way-custom', '0.7.1', { source: 'https://user:fixture-password@example.com/repo?token=fixture-token', catalog: { repo: 'https://other:fixture-catalog@example.com/repo', pin: 'abc123' } });
  fs.writeFileSync(path.join(home, 'profiles', 'Work Profile', 'plugins', 'alans-way-custom', '.hermes-catalog.json'), '{}');
  git(checkout, 'remote', 'set-url', 'origin', 'https://user:fixture-remote@example.com/repo?token=fixture-query');
  fs.writeFileSync(path.join(checkout, 'desktop', 'scripts', 'vps-browser-host.cjs'), '// local edit\n');
  const head = git(checkout, 'rev-parse', 'HEAD');
  const registry = fs.readFileSync(path.join(home, 'plugins', '.install-metadata.json'), 'utf8');
  // These fixture-only files must never be read or dumped by the diagnostic.
  fs.writeFileSync(path.join(home, 'config.yaml'), 'fixture-config-secret');
  fs.writeFileSync(path.join(home, '.env'), 'fixture-env-secret');
  const res = spawnSync('sh', [path.join(__dirname, '../scripts/diagnose-update.sh'), checkout], {
    encoding: 'utf8', env: { ...process.env, ...envFor('', home, bin, pluginEnv(home, state)) }, timeout: 15000,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Hermes: 0\.21\.6/);
  assert.match(res.stdout, /Work Profile.*alans-way-custom version: 0\.7\.1/);
  assert.match(res.stdout, /\.hermes-catalog.json: True/);
  assert.match(res.stdout, /local changes: 1/);
  assert.match(res.stdout, /is-shallow-repository: false/);
  assert.match(res.stdout, /describe --tags: v0\.3\.1/);
  assert.doesNotMatch(res.stdout, /fixture-(?:secret|password|token|catalog|remote|query|config-secret|env-secret)/);
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), head);
  assert.equal(fs.readFileSync(path.join(home, 'plugins', '.install-metadata.json'), 'utf8'), registry);
  assert.doesNotMatch(fs.readFileSync(path.join(state, 'hermes.log'), 'utf8'), /plugins update|gateway|update --check/);
});

test('a plugin clone fetch failure reports the git reason and never silently uses stale tags', async () => {
  const home = makeHermesHome(), state = makeHermesState(), { bin } = makeBin();
  addHermes(bin, state);
  const clone = makePluginClone();
  addPlugin(home, 'default', 'alans-way', '0.7.0', { source: `file://${clone}#alans-way` });
  const fakeGit = path.join(bin, 'git-error');
  fs.writeFileSync(fakeGit, `#!/bin/sh\ncase "$*" in *fetch*) echo 'fatal: https://user:fixture-password@example.com/alans-way-agents unavailable' >&2; exit 1;; esac\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
  const result = lastJson(await runScript(['--plugins'], envFor('', makeDataDir(9), bin, { ...pluginEnv(home, state), ALANS_WAY_VM_GIT: fakeGit })));
  assert.equal(result.plugins[0].status, 'skipped');
  assert.match(result.plugins[0].error, /fetch failed.*unavailable/);
  assert.doesNotMatch(result.plugins[0].error, /fixture-password/);
  assert.equal(git(clone, 'describe', '--tags').trim(), 'v0.6.0');
});


test('valid YAML scalars normalize in the actual plugin manifest reader', async () => {
  for (const value of ["'v0.7.0' # release", '"0.7.0" # release', 'v0.7.0 # release']) {
    const home = makeHermesHome(), state = makeHermesState(), { bin } = makeBin();
    addHermes(bin, state);
    addPlugin(home, 'default', 'alans-way', '0.7.0');
    fs.writeFileSync(path.join(home, 'plugins', 'alans-way', 'plugin.yaml'), `version: ${value}\n`);
    const result = lastJson(await runScript(['--plugins'], envFor('', makeDataDir(9), bin, { ...pluginEnv(home, state), ALANS_WAY_VM_BUDGET: '0' })));
    assert.equal(result.plugins[0].before, '0.7.0');
  }
});

test('host git timeout before a helper starts returns bounded JSON', async () => {
  const checkout = makeCheckout(remote), data = makeDataDir(9), { bin } = makeBin();
  const fakeGit = path.join(bin, 'git-hang'), childPid = path.join(bin, 'child.pid');
  fs.writeFileSync(fakeGit, `#!/bin/sh\ncase "$*" in *fetch*) sleep 30\nsleep 30 &\necho $! > "${childPid}"\nwait;; *) exec "${REAL_GIT}" "$@";; esac\n`, { mode: 0o755 });
  const started = Date.now();
  const result = lastJson(await runScript(['v0.3.2'], envFor(checkout, data, bin, { ALANS_WAY_VM_GIT: fakeGit, ALANS_WAY_VM_BUDGET: '4', ALANS_WAY_VM_GIT_TIMEOUT: '1' })));
  assert.equal(result.ok, false);
  assert.match(result.error, /git.*timed out|time budget/);
  assert.ok(Date.now() - started < 4000, 'a pre-helper timeout still returns within its budget');
  assert.equal(fs.existsSync(childPid), false, 'the helper phase was never reached');
});

test('hanging host git fetch and its child are killed within the VM budget with JSON', async () => {
  const checkout = makeCheckout(remote), data = makeDataDir(9), { bin } = makeBin();
  const fakeGit = path.join(bin, 'git-hang'), childPid = path.join(bin, 'child.pid');
  fs.writeFileSync(fakeGit, `#!/bin/sh\ncase "$*" in *fetch*) sleep 1.2\nsleep 30 &\necho $! > "${childPid}"\nwait;; *) exec "${REAL_GIT}" "$@";; esac\n`, { mode: 0o755 });
  const started = Date.now();
  // Give the deliberately delayed helper time to start before testing its
  // cleanup. A timeout before this phase cannot prove descendant cleanup.
  const result = lastJson(await runScript(['v0.3.2'], envFor(checkout, data, bin, { ALANS_WAY_VM_GIT: fakeGit, ALANS_WAY_VM_BUDGET: '8', ALANS_WAY_VM_GIT_TIMEOUT: '3' })));
  assert.equal(result.ok, false);
  assert.match(result.error, /git.*timed out|time budget/);
  assert.ok(Date.now() - started < 8000, 'the guest returns JSON within its budget');
  assert.ok(fs.existsSync(childPid), 'the helper must have started for this cleanup case to count');
  const pid = Number(fs.readFileSync(childPid, 'utf8').trim());
  // A killed child may briefly remain a zombie until its reaper runs.
  const status = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
  assert.ok(!status || /^Z/.test(status), `git child is still running: ${status}`);
});

test('retained CLI reasons redact URL credentials before guest JSON', async () => {
  const home = makeHermesHome(), state = makeHermesState(), { bin } = makeBin();
  addPlugin(home, 'default', 'alans-way', '0.7.0');
  const hermes = path.join(bin, 'hermes');
  fs.writeFileSync(hermes, '#!/bin/sh\necho "already at catalog pin https://synthetic-user@example.com/repo?session=synthetic-query#synthetic-fragment"\n', { mode: 0o755 });
  const res = await runScript(['--plugins'], envFor('', makeDataDir(9), bin, pluginEnv(home, state)));
  assert.doesNotMatch(res.stdout, /synthetic-/);
  assert.match(lastJson(res).plugins[0].error, /example\.com/);
});


test('Windows git supervision and YAML/reason normalization preserve the guest contract', () => {
  const ps1 = fs.readFileSync(WINDOWS_SCRIPT, 'utf8');
  assert.match(ps1, /BudgetLeft\) - 1/);
  assert.match(ps1, /WaitForExit\(\$secs \* 1000\)/);
  assert.match(ps1, /taskkill\.exe \/PID \$p.Id \/T \/F/);
  assert.doesNotMatch(ps1, /^\s*(?:\$\w+\s*=\s*\(?)?git (?:-C|rev-parse|status|fetch|merge-base|checkout)/m);
  assert.match(ps1, /error = \(Safe-Reason \$Err\)/);
  assert.match(ps1, /\$e\['error'\] = Safe-Reason \$err/);
  assert.match(ps1, /-replace '\^v', ''/);
});


test('hanging plugin clone fetch returns a skipped timeout and kills its child', async () => {
  const home = makeHermesHome(), state = makeHermesState(), { bin } = makeBin();
  addHermes(bin, state);
  const clone = makePluginClone();
  addPlugin(home, 'default', 'alans-way', '0.6.0', { source: `file://${clone}#alans-way`, revision: '0.6.0' });
  const fakeGit = path.join(bin, 'git-hang'), childPid = path.join(bin, 'child.pid');
  fs.writeFileSync(fakeGit, `#!/bin/sh\ncase "$*" in *fetch*) sleep 30 &\necho $! > "${childPid}"\nwait;; *) exec "${REAL_GIT}" "$@";; esac\n`, { mode: 0o755 });
  const started = Date.now();
  const result = lastJson(await runScript(['--plugins'], envFor('', makeDataDir(9), bin, { ...pluginEnv(home, state), ALANS_WAY_VM_GIT: fakeGit, ALANS_WAY_VM_BUDGET: '20', ALANS_WAY_VM_GIT_TIMEOUT: '1' })));
  assert.equal(result.plugins[0].status, 'skipped');
  assert.match(result.plugins[0].error, /git timed out/);
  assert.ok(Date.now() - started < 4000);
  const status = spawnSync('ps', ['-o', 'stat=', '-p', fs.readFileSync(childPid, 'utf8').trim()], { encoding: 'utf8' }).stdout.trim();
  assert.ok(!status || /^Z/.test(status), `git child is still running: ${status}`);
  assert.equal(git(clone, 'describe', '--tags').trim(), 'v0.6.0');
});

test('invalid Git call caps fall back to a positive cap within the remaining budget', () => {
  const source = fs.readFileSync(SCRIPT, 'utf8');
  const fn = (name) => source.slice(source.indexOf(name + '() {'), source.indexOf('\n}', source.indexOf(name + '() {')) + 2);
  const runner = ['have', 'budget_left', 'run_git_command'].map(fn).join('\n');
  for (const cap of ['0', '-1', 'garbage', '1.5']) {
    const result = spawnSync('/bin/sh', ['-c', 'VM_BUDGET=2; START_S=$(date +%s)\n' + runner + '\nrun_git_command /bin/sh -c "sleep 3"'], {
      encoding: 'utf8', timeout: 5000, env: { PATH: '/usr/bin:/bin', ALANS_WAY_VM_GIT_TIMEOUT: cap },
    });
    assert.equal(result.status, 124, cap + ': ' + result.stderr);
    assert.match(result.stderr, /timed out/);
  }
});

test('diagnostics scrub credentials and arbitrary queries/fragments for every URI scheme', () => {
  const home = makeHermesHome(), state = makeHermesState(), { bin } = makeBin();
  for (const scheme of ['git', 'file', 'custom+scheme']) {
    addPlugin(home, 'default', 'alans-way', '0.7.0', { source: `${scheme}://synthetic-user:synthetic-password@host/repo?opaque=synthetic-query#synthetic-fragment` });
    const res = spawnSync('sh', [path.join(__dirname, '../scripts/diagnose-update.sh')], {
      encoding: 'utf8', timeout: 15000, env: { ...envFor('', home, bin, pluginEnv(home, state)) },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stdout, /synthetic-/);
    assert.match(res.stdout, /host\/repo/);
  }
});

for (const mode of ['multi-origin', 'multi-origin-reversed', 'duplicate-origin', 'empty-extra-origin', 'no-origin', 'rewritten-origin', 'push-only', 'clean', 'clean-refused', 'plugins-only', 'dirty', 'diverged', 'other-origin', 'dirty-at-tag', 'dirty-at-latest', 'ahead', 'missing-tag']) {
  test(`file source browser pin fixture: ${mode}`, async () => {
    const home = makeHermesHome(), state = makeHermesState(), { bin } = makeBin();
    const { log } = addHermes(bin, state);
    const clone = makePluginClone(['0.3.1', '0.3.2', '0.3.3']);
    if (mode === 'dirty-at-tag') git(clone, 'checkout', '-q', 'v0.3.2');
    if (mode === 'ahead' || mode === 'dirty-at-latest') git(clone, 'checkout', '-q', 'v0.3.3');
    if (mode.startsWith('dirty')) fs.writeFileSync(path.join(clone, 'local.txt'), 'keep this edit');
    if (mode === 'diverged') {
      fs.writeFileSync(path.join(clone, 'local.txt'), 'keep this commit');
      git(clone, 'add', '.'); git(clone, 'commit', '-qm', 'local commit');
    }
    if (mode === 'other-origin') {
      git(clone, 'config', '--add', 'url.' + git(clone, 'remote', 'get-url', 'origin').trim() + '.insteadOf', 'https://github.com/other/alans-way-agents.git');
      git(clone, 'remote', 'set-url', 'origin', 'https://github.com/other/alans-way-agents.git');
    }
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
    const head = git(clone, 'rev-parse', 'HEAD');
    addProfile(home, 'work');
    for (const [profile, name] of [['default', 'alans-way'], ['work', 'alans-way-computer']]) {
      addPlugin(home, profile, name, '0.3.1', { source: `file://${clone}#${name}`, pinned: false, revision: 'metadata-must-not-be-the-version' });
      fs.writeFileSync(path.join(state, `mode.${profile}.${name}`), 'recopy');
    }
    if (mode === 'missing-tag') git(clone, 'tag', 'v0.3.4');
    if (mode === 'clean') git(clone, 'tag', '-d', 'v0.3.2');
    if (mode === 'clean-refused') {
      fs.writeFileSync(path.join(state, 'gwguard'), 'fixture');
      fs.writeFileSync(path.join(state, 'gwstate'), 'running');
      fs.writeFileSync(path.join(home, 'profiles', 'work', 'gateway.pid'), String(process.pid));
    }
    const checkout = makeCheckout(remote, mode === 'plugins-only' ? 'v0.3.2' : 'v0.3.1');
    const port = await makeStatus({ version: '0.3.2', busy: false });
    const args = mode === 'plugins-only' ? ['--plugins'] : ['v0.3.2'];
    // Force a missing source target without affecting the browser host fixture.
    if (mode === 'missing-tag') {
      const fakeGit = path.join(bin, 'git-missing-tag');
      fs.writeFileSync(fakeGit, `#!/bin/sh\ncase "$*" in *alans-way-agents-clone*'rev-parse --verify'*) exit 1;; esac\nexec "${path.join(bin, 'git')}" "$@"\n`, { mode: 0o755 });
      fs.writeFileSync(path.join(state, 'git-path'), fakeGit);
    }
    const extra = mode === 'missing-tag' ? { ALANS_WAY_VM_GIT: fs.readFileSync(path.join(state, 'git-path'), 'utf8') } : {};
    const result = lastJson(await runScript(args, envFor(checkout, makeDataDir(port), bin, { ...pluginEnv(home, state), ...extra })));
    assert.equal(result.plugins.length, 2);
    const step = { id: 'plugin', name: 'Plugins', from: '0.3.1', to: '0.3.2' };
    const rows = await runSteps([step], () => pluginStepResult(result, step));
    assert.equal(rows[0].state, ['push-only', 'clean', 'clean-refused', 'plugins-only'].includes(mode) ? 'done' : 'warn');
    if (['push-only', 'clean', 'clean-refused', 'plugins-only'].includes(mode)) {
      assert.equal(git(clone, 'rev-parse', 'HEAD'), git(clone, 'rev-parse', 'v0.3.2^{commit}'));
      if (mode === 'clean-refused') {
        assert.equal(result.gatewayRestarted, true);
        assert.match(log(), /gateway stop/); assert.match(log(), /-p work gateway start/);
      }
      for (const plugin of result.plugins) {
        assert.equal(plugin.status, 'updated'); assert.equal(plugin.after, '0.3.2'); assert.equal(plugin.repoRef, 'v0.3.2');
        const ph = plugin.profile === 'default' ? home : path.join(home, 'profiles', plugin.profile);
        assert.match(fs.readFileSync(path.join(ph, 'plugins', plugin.name, 'plugin.yaml'), 'utf8'), /version: "0.3.2"/);
      }
    } else {
      assert.equal(git(clone, 'rev-parse', 'HEAD'), head);
      for (const plugin of result.plugins) {
        assert.equal(plugin.status, 'skipped'); assert.equal(plugin.after, '0.3.1');
        assert.match(plugin.error, mode.startsWith('dirty') ? /local changes/ : ['multi-origin', 'multi-origin-reversed', 'duplicate-origin', 'empty-extra-origin', 'no-origin'].includes(mode) ? /ambiguous origin/ : ['other-origin', 'rewritten-origin'].includes(mode) ? /origin/ : mode === 'missing-tag' ? /target tag.*not available/ : /not an ancestor/);
      }
      assert.doesNotMatch(log(), /plugins update/);
      if (mode.includes('origin')) assert.doesNotMatch(fs.readFileSync(path.join(bin, 'services.log'), 'utf8'), new RegExp(`fetch ${clone}`));
      if (mode.startsWith('dirty')) assert.equal(fs.readFileSync(path.join(clone, 'local.txt'), 'utf8'), 'keep this edit');
    }
  });
}

test('installed manifest absence cannot become a version through metadata', async () => {
  const home = makeHermesHome(), state = makeHermesState(), { bin } = makeBin();
  addHermes(bin, state);
  addPlugin(home, 'default', 'alans-way', '0.3.1', { source: 'https://example.com/repo', revision: '0.3.2' });
  fs.rmSync(path.join(home, 'plugins', 'alans-way', 'plugin.yaml'));
  fs.writeFileSync(path.join(state, 'mode.default.alans-way'), 'noop');
  const result = lastJson(await runScript(['--plugins'], envFor('', makeDataDir(9), bin, pluginEnv(home, state))));
  assert.equal(result.plugins[0].before, ''); assert.equal(result.plugins[0].after, '');
  assert.equal(result.plugins[0].status, 'current'); assert.match(result.plugins[0].error, /unverified/);
});

test('catalog metadata and marker leave a file source clone untouched', async () => {
  for (const kind of ['metadata', 'marker']) {
    const home = makeHermesHome(), state = makeHermesState(), { bin } = makeBin();
    const { log } = addHermes(bin, state);
    const clone = makePluginClone(); const head = git(clone, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(clone, 'local.txt'), 'keep this');
    addPlugin(home, 'default', 'alans-way', '0.6.0', { source: `file://${clone}#alans-way`, ...(kind === 'metadata' ? { catalog: { pin: 'fixture-pin' } } : {}) });
    if (kind === 'marker') fs.writeFileSync(path.join(home, 'plugins', 'alans-way', '.hermes-catalog.json'), '{}');
    fs.writeFileSync(path.join(state, 'mode.default.alans-way'), 'catalog');
    const result = lastJson(await runScript(['--plugins'], envFor('', makeDataDir(9), bin, pluginEnv(home, state))));
    assert.equal(result.plugins[0].status, 'current'); assert.match(result.plugins[0].error, /catalog pin/);
    assert.equal(git(clone, 'rev-parse', 'HEAD'), head); assert.match(log(), /plugins update alans-way/);
    assert.equal(fs.readFileSync(path.join(clone, 'local.txt'), 'utf8'), 'keep this');
  }
});

// A fake npm that fails (or hangs) only while the checkout is on 0.3.2, and
// logs the version each install ran against.
function failingNpm(bin, marker, behaviour) {
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh
echo "npm $* $(grep -o '"version":"[0-9.]*"' package.json)" >> "${marker}"
grep -q '"version":"0.3.2"' package.json || exit 0
${behaviour}
`, { mode: 0o755 });
}
const npmRuns = (marker) => fs.readFileSync(marker, 'utf8').split('\n').filter((line) => line.startsWith('npm '));

test('a failed dependency install puts the previous checkout and its dependencies back', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  failingNpm(bin, marker, 'exit 1');
  const data = makeDataDir(await makeStatus({ version: '0.3.1', busy: false }));
  const res = await runScript(['v0.3.2'], envFor(checkout, data, bin));
  const result = lastJson(res);
  assert.equal(result.ok, false);
  assert.match(result.error, /npm ci failed/);
  assert.match(result.error, /rolled back to 0\.3\.1/i);
  assert.equal(result.version, '0.3.1');
  assert.equal(git(checkout, 'rev-parse', 'HEAD').trim(), git(checkout, 'rev-parse', 'v0.3.1^{commit}').trim());
  const runs = npmRuns(marker);
  assert.equal(runs.length, 2, runs.join('\n'));
  assert.match(runs[1], /0\.3\.1/, 'the old version got its dependencies reinstalled');
  assert.doesNotMatch(fs.readFileSync(marker, 'utf8'), /restart hermes-alans-way-browser/, 'the running broker was never touched');
});

test('a rollback returns to the branch the checkout was on', async () => {
  const checkout = makeCheckout(remote);
  git(checkout, 'checkout', '-q', '-b', 'work');
  const { bin, marker } = makeBin();
  failingNpm(bin, marker, 'exit 1');
  const data = makeDataDir(await makeStatus({ version: '0.3.1', busy: false }));
  const result = lastJson(await runScript(['v0.3.2'], envFor(checkout, data, bin)));
  assert.equal(result.ok, false);
  assert.equal(git(checkout, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'work');
});

test('an install that hangs is cut off and rolled back inside the run budget', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  failingNpm(bin, marker, 'exec sleep 60');
  const data = makeDataDir(await makeStatus({ version: '0.3.1', busy: false }));
  const began = Date.now();
  const result = lastJson(await runScript(['v0.3.2'], envFor(checkout, data, bin, { ALANS_WAY_VM_NPM_TIMEOUT: '2' })));
  assert.ok(Date.now() - began < 30000, 'the hung install did not wait out its sleep');
  assert.equal(result.ok, false);
  assert.match(result.error, /npm ci failed/);
  assert.match(result.error, /rolled back to 0\.3\.1/i);
});

test('a restart that comes back on the wrong version is rolled back and restarted again', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  const data = makeDataDir(await makeStatus({ version: '0.3.1', busy: false }));
  const result = lastJson(await runScript(['v0.3.2'], envFor(checkout, data, bin, { ALANS_WAY_VM_HEALTH_WAIT: '2' })));
  assert.equal(result.ok, false);
  assert.match(result.error, /did not come back on v0\.3\.2/);
  assert.match(result.error, /rolled back to 0\.3\.1/i);
  assert.equal(git(checkout, 'rev-parse', 'HEAD').trim(), git(checkout, 'rev-parse', 'v0.3.1^{commit}').trim());
  assert.equal((fs.readFileSync(marker, 'utf8').match(/restart hermes-alans-way-browser/g) || []).length, 2, 'old code is running again');
});

test('a rollback whose dependency reinstall fails says how to finish it by hand', async () => {
  const checkout = makeCheckout(remote);
  const { bin, marker } = makeBin();
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\necho "npm $*" >> "${marker}"\nexit 1\n`, { mode: 0o755 });
  const data = makeDataDir(await makeStatus({ version: '0.3.1', busy: false }));
  const result = lastJson(await runScript(['v0.3.2'], envFor(checkout, data, bin)));
  assert.equal(result.ok, false);
  assert.match(result.error, /npm ci/);
  assert.match(result.error, /dependencies/i);
});
