const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const script = path.join(__dirname, '../scripts/vps-computer.py');

test('the Linux desktop helper compiles', () => {
  const result = spawnSync('python3', ['-m', 'py_compile', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('the Linux desktop helper passes its pure-logic selftest without a display', () => {
  const result = spawnSync('python3', [script, 'selftest'], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const reply = JSON.parse(result.stdout);
  assert.equal(reply.ok, true);
  assert.ok(reply.checks >= 15);
});

test('once answers a bad request with a coded failure', () => {
  const result = spawnSync('python3', [script, 'once'], { encoding: 'utf8', input: '{"id":3,"cmd":"bogus"}\n' });
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout), { ok: false, error: 'unknown command bogus', code: 'bad_request', id: 3 });
  const junk = spawnSync('python3', [script, 'once'], { encoding: 'utf8', input: 'nope\n' });
  assert.equal(JSON.parse(junk.stdout).code, 'bad_request');
});

test('serve answers each line in order and exits on EOF', async () => {
  const child = spawn('python3', [script, 'serve'], { stdio: ['pipe', 'pipe', 'inherit'], env: { PATH: process.env.PATH } });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stdin.write('{"id":1,"cmd":"init","policy":{"exact":["keepassxc"],"contains":["1password"]}}\n');
  child.stdin.write('garbage\n');
  child.stdin.write('{"id":"a","cmd":"selftest"}\n');
  child.stdin.write('{"id":2,"cmd":"act","pid":0,"steps":[{"action":"press","ref":"c1"}]}\n');
  child.stdin.end();
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0);
  const lines = out.trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(lines[0], { ok: true, protocol: 2, id: 1 });
  assert.equal(lines[1].code, 'bad_request');
  assert.equal(lines[2].ok, true);
  assert.equal(lines[2].id, 'a');
  assert.equal(lines[3].id, 2);
  assert.equal(lines[3].code, 'not_found');
});

// Screenshots must work on a minimal X11 box: no ImageMagick, only whichever
// of scrot, xwd+netpbm, Pillow or ffmpeg the image ships. Stub tools sit on a
// restricted PATH so the choice of tool is hermetic on every test host.
const python = spawnSync('python3', ['-c', 'import sys;print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
const driver = `
import importlib.util
import json
import sys
spec = importlib.util.spec_from_file_location('vc', sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
try:
    data, size, box = m.capture(sys.argv[2], int(sys.argv[3]), json.loads(sys.argv[4]))
    print(json.dumps({'ok': True, 'size': list(size), 'head': data[:2].hex(), 'box': box}))
except Exception as exc:
    print(json.dumps({'ok': False, 'error': str(exc), 'code': getattr(exc, 'code', 'crash')}))
`;
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const JPEG_STUB = Buffer.concat([Buffer.from('ffd8ffc000110800100020', 'hex'), Buffer.alloc(13)]);

function toolDir(tools) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-tools-'));
  fs.writeFileSync(path.join(dir, 'canned.png'), Buffer.from(PNG_1PX, 'base64'));
  fs.writeFileSync(path.join(dir, 'canned.jpg'), JPEG_STUB);
  fs.writeFileSync(path.join(dir, 'canned.xwd'), Buffer.from('not a real xwd file'));
  fs.writeFileSync(path.join(dir, 'canned.pnm'), Buffer.concat([Buffer.from('P6\n2000 10\n255\n'), Buffer.alloc(60000, 128)]));
  for (const [name, source] of Object.entries(tools)) {
    fs.writeFileSync(path.join(dir, name), `#!${python}\nimport os, sys\nopen(os.environ['STUB_MARKER'], 'a').write('${name} ' + ' '.join(sys.argv[1:]) + '\\n')\n${source}\n`, { mode: 0o755 });
  }
  return { dir, env: { PATH: dir, DIR: dir, STUB_MARKER: path.join(dir, 'marker'), HOME: os.tmpdir() } };
}
function runCapture(dir, env, geo = '{"X":"10","Y":"20","WIDTH":"640","HEIGHT":"400"}') {
  const result = spawnSync(python, ['-c', driver, script, '42', '960', geo], { encoding: 'utf8', env });
  return { result, reply: JSON.parse(result.stdout.trim().split('\n').pop()) };
}
const readStub = (name) => `sys.stdout.buffer.write(open(os.path.join(os.environ['DIR'], ${JSON.stringify(name)}), 'rb').read())`;
const writeToArg = 'open(sys.argv[-1], "wb").write(open(os.environ["CANNED"], "rb").read())';
const displayStub = "if sys.argv[1:] == ['getdisplaygeometry']: print('700 500')";

test('capture falls back to scrot when ImageMagick is absent', () => {
  const { dir, env } = toolDir({
    scrot: writeToArg,
    ffmpeg: readStub('canned.jpg'),
  });
  env.CANNED = path.join(dir, 'canned.png');
  const { result, reply } = runCapture(dir, env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(reply.ok, true, reply.error);
  assert.equal(reply.head, 'ffd8', 'the reply is a JPEG either way the stub PNG was converted');
  assert.ok(reply.size[0] > 0 && reply.size[1] > 0, 'jpeg dimensions are reported');
  const marker = fs.readFileSync(path.join(dir, 'marker'), 'utf8');
  assert.match(marker, /scrot -a 10,20,640,400/, `the window rectangle went to scrot: ${marker}`);
  assert.doesNotMatch(marker, /import/, 'ImageMagick is never invoked when absent');
});

test('capture clamps the grab rectangle to the display for region tools', () => {
  const { dir, env } = toolDir({
    xdotool: displayStub,
    scrot: writeToArg,
    ffmpeg: readStub('canned.jpg'),
  });
  env.CANNED = path.join(dir, 'canned.png');
  // A 640x400 window at x=650 on a 700x500 screen hangs 590px off the edge.
  const { result, reply } = runCapture(dir, env, '{"X":"650","Y":"20","WIDTH":"640","HEIGHT":"400"}');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(reply.ok, true, reply.error);
  const marker = fs.readFileSync(path.join(dir, 'marker'), 'utf8');
  assert.match(marker, /scrot -a 650,20,50,400/, `the box was pulled inside the screen: ${marker}`);
  assert.deepEqual(reply.box, [650, 20, 50, 400], 'the rectangle reported is the one grabbed');
});

test('capture falls back to xwd plus netpbm, scaling wide windows', () => {
  const { dir, env } = toolDir({
    xwd: readStub('canned.xwd'),
    xwdtopnm: readStub('canned.pnm'),
    pnmscale: `data = sys.stdin.buffer.read()\nsys.stdout.buffer.write(data)`,
    pnmtojpeg: readStub('canned.jpg'),
  });
  const { result, reply } = runCapture(dir, env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(reply.ok, true, reply.error);
  assert.equal(reply.head, 'ffd8');
  assert.deepEqual(reply.size, [32, 16], 'the netpbm stub jpeg reports its own size');
  const marker = fs.readFileSync(path.join(dir, 'marker'), 'utf8');
  assert.match(marker, /xwd -silent -id 42/, `the window id went to xwd: ${marker}`);
  assert.match(marker, /pnmscale -width 960/, 'the 2000px window is scaled to the cap');
});

test('capture reports a coded failure when no capture tool exists', () => {
  const { dir, env } = toolDir({});
  const { reply } = runCapture(dir, env);
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'unsupported_action', 'a missing capability stays coded for the caller');
  assert.match(reply.error, /No screenshot tool/);
});

test('capture reports a plain failure when tools exist but cannot grab', () => {
  const { dir, env } = toolDir({
    scrot: 'sys.exit(1)',
  });
  const { reply } = runCapture(dir, env);
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'failed');
  assert.match(reply.error, /Could not capture that window/);
});

// Hermes puts its bundled Python, which has no python3-gi, first on the PATH
// of an MCP server's children (#220).
test('the launcher ignores a python3 earlier on PATH when the system one exists', { skip: !fs.existsSync('/usr/bin/python3') }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-path-'));
  fs.writeFileSync(path.join(dir, 'python3'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const launcher = path.join(__dirname, '../src/vps-computer.cjs');
  const result = spawnSync(process.execPath, ['-e', `console.log(require(${JSON.stringify(launcher)}).python)`], {
    encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}` },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '/usr/bin/python3');
});

test('a snapshot on the agent desktop fails loudly when python3-gi is missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-nogi-'));
  fs.mkdirSync(path.join(dir, 'gi'));
  fs.writeFileSync(path.join(dir, 'gi', '__init__.py'), "raise ImportError('No module named gi')\n");
  const input = '{"id":0,"cmd":"init","policy":{"exact":[],"contains":[]}}\n'
    + `{"id":1,"cmd":"snapshot","pid":${process.pid}}\n`;
  const result = spawnSync('python3', [script, 'serve'], {
    encoding: 'utf8', input, env: { PATH: process.env.PATH, PYTHONPATH: dir, ALANS_WAY_AGENT_DESKTOP: '1' },
  });
  assert.equal(result.status, 0, result.stderr);
  const reply = JSON.parse(result.stdout.trim().split('\n')[1]);
  assert.equal(reply.ok, false, 'an empty tree must not pass for a working snapshot');
  assert.equal(reply.code, 'needs_gi');
  assert.match(reply.error, /python3-gi/);
});

// Waiting for AT-SPI replies blocks in the main loop instead of spinning at 2 kHz.
test('Bus.many waits by blocking in the GLib main loop and returns every reply or a timeout', () => {
  const manyDriver = `
import importlib.util, json, sys, time
spec = importlib.util.spec_from_file_location('vc', sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
queue, iterations, sleeps, destroyed = [], [], [], []
class Source:
    def set_callback(self, fn): pass
    def attach(self, context): pass
    def destroy(self): destroyed.append(1)
class Context:
    def iteration(self, may_block):
        iterations.append(may_block)
        if queue: queue.pop(0)()
        return True
class GLib:
    class VariantType:
        @staticmethod
        def new(reply): return reply
    class MainContext:
        @staticmethod
        def default(): return Context()
    @staticmethod
    def timeout_source_new(ms): return Source()
class Gio:
    class DBusCallFlags: NONE = 0
class Res:
    def __init__(self, value, fail=False): self.value, self.fail = value, fail
class Conn:
    def call(self, dest, path, iface, method, args, reply, flags, ms, cancel, done, index):
        res = Res(dest, fail=(dest == 'bad'))
        class Source2:
            def call_finish(self, r):
                if r.fail: raise RuntimeError('boom')
                class U:
                    def unpack(self_inner): return r.value
                return U()
        queue.append(lambda: done(Source2(), res, index))
bus = m.Bus.__new__(m.Bus)
bus.GLib, bus.Gio, bus.conn = GLib, Gio, Conn()
time.sleep = lambda *_: sleeps.append(1)
out = bus.many([('a', '/', 'i', 'm', None, '(s)'), ('bad', '/', 'i', 'm', None, '(s)'), ('c', '/', 'i', 'm', None, '(s)')])
print(json.dumps({'values': [x if isinstance(x, str) else type(x).__name__ for x in out], 'iterations': iterations, 'sleeps': len(sleeps), 'destroyed': len(destroyed)}))
`;
  const result = spawnSync(python, ['-c', manyDriver, script], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(result.status, 0, result.stderr);
  const reply = JSON.parse(result.stdout.trim().split('\n').pop());
  assert.deepEqual(reply.values, ['a', 'RuntimeError', 'c']);
  assert.deepEqual(reply.iterations, [true, true, true]);
  assert.equal(reply.sleeps, 0);
  assert.equal(reply.destroyed, 1);
});
