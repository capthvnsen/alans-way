const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const win = require('../src/win-computer.cjs');
const source = path.join(__dirname, '..', 'scripts', 'win-computer.cs');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function moveWindow(pid, x, y, width, height) {
  const script = `
Add-Type -Namespace Win32 -Name WindowMove -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool MoveWindow(System.IntPtr hWnd, int X, int Y, int nWidth, int nHeight, bool bRepaint);
'@
$process = Get-Process -Id ${pid}
if (-not [Win32.WindowMove]::MoveWindow($process.MainWindowHandle, ${x}, ${y}, ${width}, ${height}, $true)) { exit 4 }
`;
  const moved = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8' });
  assert.equal(moved.status, 0, moved.stdout + moved.stderr);
}

test('the Windows computer helper only runs on Windows', async () => {
  if (process.platform === 'win32') return;
  await assert.rejects(win.service.apps(), /only runs on Windows/);
  await assert.rejects(win.service.snapshot('bot', 1), /only runs on Windows/);
  await assert.rejects(win.service.screenshot(1), /only runs on Windows/);
});

test('the Windows driver speaks the shared desktop protocol', () => {
  const cs = fs.readFileSync(source, 'utf8');
  for (const mode of ['serve', 'once', 'selftest']) {
    assert.ok(cs.includes(`case "${mode}"`), `missing mode ${mode}`);
  }
  for (const command of ['apps', 'snapshot', 'press', 'click', 'type', 'drag', 'shot', 'init', 'act', 'menu']) {
    assert.ok(cs.includes(`"${command}"`), `missing command ${command}`);
  }
  for (const action of ['double_click', 'right_click', 'scroll', 'key', 'menu']) {
    assert.ok(cs.includes(`case "${action}"`), `missing action ${action}`);
  }
  for (const code of ['stale_ref', 'unsupported_action', 'off_limits', 'not_found', 'in_front', 'no_window', 'unresponsive']) {
    assert.ok(cs.includes(`"${code}"`), `missing code ${code}`);
  }
  for (const key of ['bundleId', 'frontmost', 'elements', 'generation', 'truncated', 'cursorMoved', 'imageWidth', 'imageHeight', 'windowX', 'windowWidth', 'settleMs']) {
    assert.ok(cs.includes(key), `missing key ${key}`);
  }
  for (const message of [
    'Password fields are off limits.',
    'Unknown ref. Take a fresh snapshot.',
    'App not found.',
    'That app is off limits.',
    'That app has no window to capture.',
    'That app is the one in front. Leave it there; the pointer stays where it is.',
    'Windows cannot send modified keys to a background app without taking focus.',
    'That app is not responding.',
  ]) {
    assert.ok(cs.includes(message), `missing message ${message}`);
  }
  assert.ok(cs.includes('"c" + book.Next'), 'refs use the c<N> scheme');
  assert.ok(!cs.includes('"c" + (i + 1)') && !cs.includes('"c" + (index + 1)'), 'refs are not positions in the tree');
  assert.ok(!/\$"/.test(cs) && !cs.includes('?.') && !cs.includes('nameof(') && !cs.includes('=>'), 'the in-box csc only speaks C# 5');
});

test('the Windows driver hit-tests coordinate clicks live and validates their supplied generation', () => {
  const cs = fs.readFileSync(source, 'utf8');
  const hit = cs.slice(cs.indexOf('static Found HitAtPoint'), cs.indexOf('static bool Invoke'));
  assert.ok(!hit.includes('Cached('), 'a coordinate click never prefers a cached rectangle');
  assert.match(hit, /AutomationElement\.FromPoint/);
  const act = cs.slice(cs.indexOf('static Dictionary<string, object> CmdAct'), cs.indexOf('static Dictionary<string, object> CmdMenu'));
  assert.match(act, /needsPoint/);
  assert.match(act, /Has\(step, "x"\) && Has\(step, "y"\)[\s\S]*?needsPoint = true/);
  assert.match(act, /EnsureRefs\(pid, \(int\)\(double\)req\["generation"\], refs, needsPoint\)/);
  const ensure = cs.slice(cs.indexOf('static void EnsureRefs('), cs.indexOf('static Found RefOf('));
  assert.match(ensure, /requireGeneration && snap\.Generation != generation/);
  assert.match(ensure, /"stale_ref", "stale_ref: The app changed since your snapshot\. Take a fresh snapshot\."/);
});

test('the Windows driver stops input when PostMessage refuses delivery', () => {
  const cs = fs.readFileSync(source, 'utf8');
  assert.match(cs, /static void RequirePosted\(/);
  assert.match(cs, /if \(!sent\) throw Err\(/, 'the first refusal throws before later input');
  assert.match(cs, /The window closed or refused input\. Take a fresh snapshot\./);
  const mouse = cs.slice(cs.indexOf('static Dictionary<string, object> StepMouse'), cs.indexOf('static bool VirtualKey'));
  const key = cs.slice(cs.indexOf('static Dictionary<string, object> StepKey'), cs.indexOf('static bool IsMenuHost'));
  for (const [name, body] of [['mouse', mouse], ['key', key]]) {
    assert.equal((body.match(/PostMessage\(/g) || []).length, (body.match(/RequirePosted\(/g) || []).length, `${name} checks every PostMessage result`);
    assert.ok(!/(^|[;\s])PostMessage\(/.test(body), `${name} never ignores PostMessage`);
  }
});

test('the Windows driver keeps results when the post-step walk fails, sees UIA focus, and sends shift+letter', () => {
  const cs = fs.readFileSync(source, 'utf8');
  const act = cs.slice(cs.indexOf('static Dictionary<string, object> CmdAct'), cs.indexOf('static Dictionary<string, object> CmdMenu'));
  assert.match(act, /try \{\s*var snap = DoWalk\(pid\);[\s\S]*?\} catch \(Exception\) \{[\s\S]*?"note"/, 'a failed walk after the steps still returns their results');
  const key = cs.slice(cs.indexOf('static Dictionary<string, object> StepKey'), cs.indexOf('static bool IsMenuHost'));
  assert.match(key, /CheckFocus\(/, 'the UIA focus is checked for a password');
  assert.match(cs, /HasKeyboardFocusProperty/);
  assert.match(cs, /static void CheckFocus[\s\S]*?\.Current\.IsPassword/);
  assert.match(key, /ToUpperInvariant/, 'shift+letter is sent as the capital letter');
});

test('the Windows helper names a process from its image path first, then falls back, and never caches an unreadable start', () => {
  const cs = fs.readFileSync(source, 'utf8');
  const name = cs.slice(cs.indexOf('static string ProcessName(int pid)'), cs.indexOf('static List<App> Apps()'));
  assert.ok(name.indexOf('ImagePath(pid') < name.indexOf('MainModule'), 'the limited-right image path is tried before MainModule');
  assert.match(name, /MainModule[\s\S]*process\.ProcessName/, 'ProcessName is the last fallback');
  assert.match(name, /if \(created != 0 && name\.Length > 0\)/, 'a name is cached only with a readable creation time');
  assert.match(cs, /static string ExeName\(/);
  assert.match(cs, /Check\(Rules\.ExeName\("", "Notepad"\) == "Notepad\.exe"/, 'the pure name logic is in the selftest');
  const check = cs.slice(cs.indexOf('static void CheckApp(int pid)'), cs.indexOf('static double Clean('));
  assert.ok(check.indexOf('name.Length == 0') < check.indexOf('in_front'), 'an unknown name is still blocked');
  assert.ok(!/\bout var\b|=> *[{(a-z]/.test(name), 'the name lookup stays C# 5');
});

test('the Windows driver keeps refs on the RuntimeId and checks each ref against the tree the caller saw', () => {
  const cs = fs.readFileSync(source, 'utf8');
  const cache = cs.slice(cs.indexOf('static CacheRequest WalkCache()'), cs.indexOf('static string Role('));
  assert.match(cache, /request\.Add\(AutomationElement\.RuntimeIdProperty\)/);
  assert.match(cache, /request\.Add\(ExpandCollapsePattern\.ExpandCollapseStateProperty\)/, 'expand/collapse state rides on the walk cache');
  const ensure = cs.slice(cs.indexOf('static void EnsureRefs('), cs.indexOf('static Found RefOf('));
  assert.match(ensure, /Refs\.Lookup\(book, generation\)/);
  assert.ok(ensure.indexOf('Refs.Lookup(book, generation)') < ensure.indexOf('DoWalk(pid)'), "the caller's record is read before the walk replaces it");
  assert.ok(!ensure.includes('snap.Generation == generation'), 'an unchanged generation still compares each ref');
  assert.match(ensure, /Refs\.StillSame\(then, now\)/);
  assert.match(ensure, /"stale_ref: " \+ reference \+ " is gone or changed since your snapshot\. Take a fresh snapshot\."/);
  const same = cs.slice(cs.indexOf('public static bool StillSame('), cs.indexOf('public static string Signature('));
  assert.match(same, /then\.Key\.Length > 0/);
  const signature = cs.slice(cs.indexOf('public static string Signature('), cs.indexOf('\n  }', cs.indexOf('public static string Signature(')));
  assert.match(signature, /ordinal\.ToString\(CultureInfo\.InvariantCulture\)/);
  const fingerprint = cs.slice(cs.indexOf('static int Fingerprint('), cs.indexOf('static Dictionary<string, object> ElementJson'));
  assert.match(fingerprint, /Gen\.Line\(item\.Ref, item\.Role, item\.Name \+ "\|" \+ item\.Context/);
  const refOf = cs.slice(cs.indexOf('static Found RefOf('), cs.indexOf('static Found HitAt('));
  assert.ok(!refOf.includes('int.TryParse'), 'RefOf does not parse a positional index');
  const put = cs.slice(cs.indexOf('static void CachePut('), cs.indexOf('static void CachePrune('));
  assert.match(put, /refBooks\.Remove\(/);
  const prune = cs.slice(cs.indexOf('static void CachePrune('), cs.indexOf('static Snap Cached('));
  assert.match(prune, /refBooks\.Remove\(/);
  const book = cs.slice(cs.indexOf('static Refs.Book RefBook('), cs.indexOf('static Snap DoWalk('));
  assert.match(book, /created == 0 \|\|[^\n]*book\.Created != created/);
  const walk = cs.slice(cs.indexOf('static Snap DoWalk('), cs.indexOf('static void Collect('));
  assert.match(walk, /Refs\.Conflicts\(book, snap\.Generation, seen\)/, 'a conflicting tree claims a fresh generation');
  for (const check of [
    'fresh refs', 'stable refs', 'empty key never binds by key', 'rebound ref refused',
    'same control accepted', 'recycled row refused', 'shifted namesake refused',
    'empty key refused', 'history capped', 'repeat generation keeps its record',
    'evicted generation missing', 'unchanged tree keeps its generation',
    'rebuilt control claims a new generation', 'changed expansion claims a new generation',
    'free generation never conflicts', 'runtime id key', 'toggle states',
    'flipped toggle refused', 'mixed toggle refused',
    'changed expansion refused', 'same expansion accepted',
  ]) {
    assert.ok(cs.includes(`"${check}"`), `missing selftest check ${check}`);
  }
});

test('the Windows driver keeps toggle state in the name past the length cap', () => {
  const cs = fs.readFileSync(source, 'utf8');
  const read = cs.slice(cs.indexOf('static Found Read('), cs.indexOf('static Refs.Book RefBook('));
  const cap = read.indexOf('name = Cap(name, NameCap);');
  assert.ok(cap > 0, 'the label is capped on its own');
  assert.ok(read.indexOf('Refs.ToggleSuffix(') > cap, 'toggle state is appended after the cap');
  assert.ok(read.indexOf('" disabled"') > cap, 'disabled is appended after the cap');
  assert.match(read, /item\.Name = name;/);
  assert.ok(!/item\.Name = Cap\(name, NameCap\);\s*item\.Value/.test(read), 'the full name is not capped again');
});

// Runs the pure ref logic for real wherever a .NET SDK is installed (GitHub's Linux and Mac runners have one).
test('the Windows ref book passes its checks under a C# 5 compiler off Windows', (t) => {
  if (process.platform === 'win32') return t.skip('the full selftest runs with the in-box csc below');
  const env = { ...process.env, DOTNET_NOLOGO: '1', DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1' };
  const sdk = spawnSync('dotnet', ['--version'], { encoding: 'utf8', env });
  if (sdk.status !== 0) return t.skip('no .NET SDK');
  const cs = fs.readFileSync(source, 'utf8');
  const usings = cs.split(/\r?\n/).filter((line) => /^using System(\.Collections\.Generic|\.Globalization|\.IO|\.Text)?;$/.test(line));
  const pure = cs.slice(cs.indexOf('// <pure>'), cs.indexOf('// </pure>'));
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'win-refs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'pure.cs'), `${usings.join('\n')}\n${pure}\nstatic class Harness { static void Main() { SelfTest.RefChecks(); Console.WriteLine("refs ok"); } }\n`);
  fs.writeFileSync(path.join(dir, 'refs.csproj'), `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net${sdk.stdout.trim().split('.')[0]}.0</TargetFramework><LangVersion>5</LangVersion><Nullable>disable</Nullable><ImplicitUsings>disable</ImplicitUsings></PropertyGroup></Project>`);
  const run = spawnSync('dotnet', ['run', '--project', dir], { encoding: 'utf8', env, timeout: 120000 });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /refs ok/);
});

test('the Windows helper compiles and drives notepad', async (t) => {
  if (process.platform !== 'win32') return;
  const exe = await win.ensureBinary();
  assert.ok(fs.existsSync(exe), 'ensureBinary produced win-computer.exe');
  const selftest = spawnSync(exe, ['selftest'], { encoding: 'utf8' });
  assert.equal(JSON.parse(selftest.stdout).ok, true, selftest.stdout);
  let notepad;
  try {
    notepad = spawn('notepad.exe');
  } catch {
    return t.skip('notepad.exe is unavailable');
  }
  notepad.on('error', () => {});
  t.after(() => { try { notepad.kill(); } catch {} win.close(); });
  if (!notepad.pid) return t.skip('notepad.exe is unavailable');
  let app;
  for (let attempt = 0; attempt < 40 && !app; attempt += 1) {
    await sleep(500);
    app = (await win.service.apps()).find((item) => item.pid === notepad.pid);
  }
  if (!app) return t.skip('notepad opened no visible window in this session');
  assert.equal(typeof app.name, 'string');
  assert.equal(typeof app.bundleId, 'string');
  assert.equal(typeof app.frontmost, 'boolean');
  assert.notEqual(app.bundleId, '', 'the helper could not read notepad.exe\'s name, so every action on it is refused as off limits');
  // CI runners run everything as administrator, and elevated apps are off limits by design.
  const elevated = spawnSync('whoami', ['/groups'], { encoding: 'utf8' }).stdout.includes('S-1-16-12288');
  if (elevated) {
    await assert.rejects(win.service.snapshot('bot', notepad.pid), /runs as administrator/);
    return;
  }
  if (app.frontmost) {
    await assert.rejects(win.service.snapshot('bot', notepad.pid), /in front/);
    return;
  }
  const snapshot = await win.service.snapshot('bot', notepad.pid);
  assert.ok(Number.isInteger(snapshot.generation));
  assert.ok(snapshot.elements.length > 0, 'snapshot lists controls');
  const first = snapshot.elements[0];
  assert.match(first.ref, /^c\d+$/);
  assert.equal(typeof first.role, 'string');
  assert.equal(typeof first.name, 'string');
  await assert.rejects(win.service.action('bot', notepad.pid, { action: 'press', ref: 'c9999', generation: snapshot.generation }), /stale_ref|Unknown ref/);
  await assert.rejects(win.service.action('bot', notepad.pid, { action: 'press', ref: 'c1', generation: snapshot.generation + 1 }), /stale_ref/);
  await assert.rejects(win.service.action('bot', notepad.pid, {
    action: 'click', x: Math.floor(first.x + first.width / 2), y: Math.floor(first.y + first.height / 2), generation: snapshot.generation + 1,
  }), /stale_ref/);
  const menu = snapshot.elements.find((element) => element.role === 'MenuItem');
  if (menu) {
    const before = await win.service.screenshot(notepad.pid, 320);
    moveWindow(notepad.pid, Math.round(before.windowX + before.windowWidth + 40), Math.round(before.windowY), Math.round(before.windowWidth), Math.round(before.windowHeight));
    await sleep(250);
    await assert.rejects(win.service.action('bot', notepad.pid, {
      action: 'click', x: Math.floor(menu.x + menu.width / 2), y: Math.floor(menu.y + menu.height / 2),
    }), /No control at that point/);
    moveWindow(notepad.pid, Math.round(before.windowX), Math.round(before.windowY), Math.round(before.windowWidth), Math.round(before.windowHeight));
  }
  const edit = snapshot.elements.find((element) => element.role === 'Edit' || element.role === 'Document');
  if (edit) {
    try {
      const typed = await win.service.action('bot', notepad.pid, { action: 'type', ref: edit.ref, text: 'hello from ci', generation: snapshot.generation });
      assert.equal(typed.ok, true);
      assert.equal(typed.cursorMoved, false);
    } catch (error) {
      assert.match(error.message, /does not take text|off limits|in front|stale_ref/);
    }
  }
  const shot = await win.service.screenshot(notepad.pid, 640);
  const jpeg = Buffer.from(shot.image, 'base64');
  assert.equal(jpeg[0], 0xff, 'jpeg starts with the SOI marker');
  assert.equal(jpeg[1], 0xd8, 'jpeg starts with the SOI marker');
  assert.ok(shot.imageWidth >= 1 && shot.imageWidth <= 640, 'image stays under the cap');
  assert.ok(shot.imageHeight >= 1);
  assert.ok(shot.windowWidth > 0 && shot.windowHeight > 0);
  assert.equal(typeof shot.windowX, 'number');
});

test('the Windows driver blocks menu presses on a focused password and never fails open on UIA errors', () => {
  const cs = fs.readFileSync(source, 'utf8');
  const menu = cs.slice(cs.indexOf('static Dictionary<string, object> StepMenu'), cs.indexOf('static List<string> StringList'));
  assert.match(menu, /CheckFocus\(pid, /, 'menu items are not pressed into a password field');
  const focus = cs.slice(cs.indexOf('static void CheckFocus'), cs.indexOf('static IntPtr Long('));
  assert.match(focus, /int state = 2;/, 'unverified unless the read finished cleanly');
  assert.match(focus, /\.Join\(\d+\)/, 'the focus search is time capped');
  assert.match(focus, /CacheRequest/, 'IsPassword rides on the search');
  assert.ok(!/return false;/.test(focus) && !/state = 0;\s*\}\s*catch/.test(focus), 'no path reports a field as safe except a clean read');
});

test('the Windows driver checks focus for menu item clicks, reports an unverifiable focus apart from a password, and caps every probe', () => {
  const cs = fs.readFileSync(source, 'utf8');
  const focus = cs.slice(cs.indexOf('static void CheckFocus'), cs.indexOf('static IntPtr Long('));
  assert.match(focus, /"focus_unverified", "Could not verify which field has focus; retry or snapshot first\."/);
  assert.match(focus, /"off_limits", "Password fields are off limits\."/);
  assert.match(focus, /PasswordWindow\(focusWindow\)/, 'the window probe runs under the capped worker');
  const key = cs.slice(cs.indexOf('static Dictionary<string, object> StepKey'), cs.indexOf('static bool IsMenuHost'));
  assert.ok(!/PasswordWindow\(target\)/.test(key), 'no uncapped window probe on the calling thread');
  for (const name of ['StepPress', 'StepClick', 'StepMouse']) {
    const start = cs.indexOf(`static Dictionary<string, object> ${name}(`);
    const body = cs.slice(start, cs.indexOf('\n  }\n', start));
    assert.match(body, /ControlType\.MenuItem/, `${name} checks menu items`);
    assert.match(body, /CheckFocus\(pid, /, `${name} verifies focus`);
  }
  const menu = cs.slice(cs.indexOf('static Dictionary<string, object> StepMenu'), cs.indexOf('static List<string> StringList'));
  assert.ok(!/top != IntPtr\.Zero &&/.test(menu), 'no main window does not skip the check');
});

