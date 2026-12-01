// A stand-in for the platform helpers: speaks protocol v2 over stdio.
// Behaviour is steered by env FAKE_MODE: ok | crash-on-serve | hang | hang-init | die-after-init | crash-mid-act | shot-elsewhere.
const readline = require('node:readline');
const mode = process.env.FAKE_MODE || 'ok';
const command = process.argv[2];
let policy = null;
let misses = 0;
const reply = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const handle = (request) => {
  if (request.policy) policy = request.policy;
  if (mode === 'hang-init' && command === 'serve') return;
  if (request.cmd === 'init') return reply({ id: request.id, ok: true, protocol: 2, ...(mode === 'old-helper' ? {} : { windowBinding: true }), pid: process.pid });
  if (mode === 'hang') return;
  if ((mode === 'busy-once-act' && misses++ < 1 || mode === 'always-busy-act') && request.cmd === 'act') return reply({ id: request.id, ok: false, code: 'in_front', error: 'You are using that app right now.' });
  if (mode === 'always-not-found' || (mode === 'flaky-not-found' && misses++ < 1)) return reply({ id: request.id, ok: false, code: 'not_found', error: 'App not found.' });
  if (mode === 'bad-menu' && request.cmd === 'menu') return reply({ id: request.id, ok: false, code: 'not_found', error: 'No such menu item.' });
  if (mode === 'reject-settle' && request.cmd === 'act' && request.settleMs !== undefined) return reply({ id: request.id, ok: false, code: 'bad_request', error: 'settleMs sent' });
  if (mode === 'crash-mid-act' && request.cmd === 'act') process.exit(3);
  if (mode === 'press-may-have-run' && request.cmd === 'act') return reply({ id: request.id, ok: true, results: [{ ok: false, code: 'unresponsive', error: `The app did not answer the press, so it may have run (act ${++misses}).` }] });
  if (request.cmd === 'apps') return reply({ id: request.id, ok: true, apps: [
    { name: 'X', bundleId: 'x', pid: process.pid, frontmost: false }, { name: 'Front', bundleId: 'front', pid: 3, frontmost: true },
    { name: '1Password', bundleId: 'com.1password.1password', pid: 4, frontmost: false }, { name: 'Device Hub', bundleId: 'com.apple.dt.Devices', pid: -1, frontmost: false },
  ], policy });
  if (mode === 'snapshot-in-front' && request.cmd === 'snapshot') return reply({ id: request.id, ok: false, code: 'in_front', error: 'That app is the one in front.' });
  if (mode === 'snapshot-not-found' && request.cmd === 'snapshot') return reply({ id: request.id, ok: false, code: 'not_found', error: 'App not found.' });
  if (request.cmd === 'snapshot') return reply({ id: request.id, ok: true, windowId: request.windowId, generation: 7, elements: [{ ref: 'c1', role: 'AXButton', name: 'Go' }], helper: process.pid, policy, pin: request.pin });
  if (request.cmd === 'shot') return reply({
    id: request.id, ok: true, windowId: request.windowId, image: 'x', imageWidth: 1, imageHeight: 1, windowX: 0, windowY: 0, windowWidth: 1, windowHeight: 1,
    ...(mode === 'shot-elsewhere' ? { note: 'Read only: elsewhere.' } : {}),
  });
  if (request.cmd === 'act') {
    if ((request.steps.some((step) => typeof step.ref === 'string') && request.generation !== undefined && request.generation !== 7) || request.steps.some((step) => step.ref === 'gone')) return reply({ id: request.id, ok: false, code: 'stale_ref', error: 'The app changed since your snapshot. Take a fresh snapshot.' });
    const results = request.steps.map((step) => (step.action === 'scroll' ? { ok: false, code: 'unsupported_action', error: 'No scroll here.' } : { ok: true, cursorMoved: false }));
    return reply({ id: request.id, ok: true, windowId: request.windowId, results: results.slice(0, results.findIndex((r) => !r.ok) + 1 || results.length), generation: 8, elements: [{ ref: 'c1', role: 'AXButton', name: 'Done' }], steps: request.steps });
  }
  return reply({ id: request.id, ok: false, code: 'bad_request', error: `unknown command ${request.cmd}` });
};
if (mode === 'ok' && process.env.FAKE_STARTUP_DELAY_MS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_STARTUP_DELAY_MS));
if (command === 'serve') {
  if (mode === 'crash-on-serve') { process.stderr.write('cannot serve here\n'); process.exit(1); }
  readline.createInterface({ input: process.stdin }).on('line', (line) => { if (line.trim()) handle(JSON.parse(line)); }).on('close', () => process.exit(0));
} else if (command === 'once') {
  readline.createInterface({ input: process.stdin }).once('line', (line) => { handle(JSON.parse(line)); setTimeout(() => process.exit(0), 20); });
} else process.exit(2);
