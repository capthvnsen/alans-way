const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isNewer, canSelfUpdate, bundleLocation, swapAppBundle } = require('../src/mac-update.cjs');

const dirs = [];
after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });

const writeBundle = (app, marker, { executable = true } = {}) => {
  fs.mkdirSync(path.join(app, 'Contents/MacOS'), { recursive: true });
  fs.writeFileSync(path.join(app, 'Contents/Info.plist'), marker);
  if (executable) fs.writeFileSync(path.join(app, 'Contents/MacOS/alans-way-localapp'), '#!/bin/sh\n', { mode: 0o755 });
};
const markerIn = (app) => (fs.existsSync(path.join(app, 'Contents/Info.plist')) ? fs.readFileSync(path.join(app, 'Contents/Info.plist'), 'utf8').trim() : null);

function swapFixture({ staleOld = false, staleUpdate = false, incompleteSource = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-swap-')); dirs.push(dir);
  const dest = path.join(dir, 'Applications', 'alans-way-localapp.app');
  const source = path.join(dir, 'mounted', 'alans-way-localapp.app');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  writeBundle(dest, 'old');
  writeBundle(source, 'new', { executable: !incompleteSource });
  if (staleOld) fs.renameSync(dest, `${dest}.old`);
  if (staleUpdate) writeBundle(`${dest}.update`, 'interrupted');
  const copyRun = (command, args) => {
    assert.equal(command, 'ditto');
    fs.cpSync(args[0], args[1], { recursive: true });
  };
  return { dir, dest, source, copyRun };
}


test('version compare', () => {
  assert.equal(isNewer('v0.3.1', '0.3.0'), true);
  assert.equal(isNewer('0.3.0', '0.3.0'), false);
  assert.equal(isNewer('0.10.0', '0.9.9'), true);
  assert.equal(isNewer('0.2.9', '0.3.0'), false);
  assert.equal(isNewer('0.3.1-rc.1', '0.3.0'), false);
  assert.equal(isNewer('', '0.3.0'), false);
  assert.equal(isNewer('garbage', '0.3.0'), false);
});
test('only an app bundle outside a mounted image can swap itself', () => {
  assert.equal(canSelfUpdate('/Applications/alans-way-localapp.app'), true);
  assert.equal(canSelfUpdate('/Volumes/alans-way-localapp/alans-way-localapp.app'), false);
  assert.equal(canSelfUpdate('/private/var/folders/x/AppTranslocation/y/d/alans-way-localapp.app'), false);
  assert.equal(canSelfUpdate(''), false);
});

test('bundleLocation accepts only /Applications/<productName>.app', () => {
  const at = (p) => bundleLocation(p, 'alans-way-localapp');
  assert.deepEqual(at('/Applications/alans-way-localapp.app'), { ok: true, kind: 'applications', path: '/Applications/alans-way-localapp.app' });
  assert.equal(at('/Applications/alans-way-localapp 3.app').kind, 'duplicate');
  assert.equal(at('/Applications/alans-way-localapp 2.app').ok, false);
  assert.equal(at('/Users/you/Downloads/alans-way-localapp.app').kind, 'downloads');
  assert.equal(at('/Volumes/alans-way-localapp 0.4.0/alans-way-localapp.app').kind, 'dmg');
  assert.equal(at('/Users/you/Desktop/alans-way-localapp.app').kind, 'other');
});



test('the self-update swap installs a fully staged copy and removes its backup copies', () => {
  const { dest, source, copyRun } = swapFixture();
  swapAppBundle(dest, source, copyRun);
  assert.equal(markerIn(dest), 'new');
  assert.ok(!fs.existsSync(`${dest}.old`) && !fs.existsSync(`${dest}.update`));
});

test('the self-update swap leaves the old app alone when the copy fails', () => {
  const { dest, source } = swapFixture();
  assert.throws(() => swapAppBundle(dest, source, (command, args) => {
    fs.mkdirSync(path.join(args[1], 'Contents'), { recursive: true });
    throw new Error('disk full');
  }), /could not be copied next to the app/);
  assert.equal(markerIn(dest), 'old');
  assert.ok(!fs.existsSync(`${dest}.old`) && !fs.existsSync(`${dest}.update`));
});

test('the self-update swap rejects an incomplete copy before moving the old app', () => {
  const { dest, source, copyRun } = swapFixture({ incompleteSource: true });
  assert.throws(() => swapAppBundle(dest, source, copyRun), /copied update is incomplete/);
  assert.equal(markerIn(dest), 'old');
  assert.ok(!fs.existsSync(`${dest}.old`) && !fs.existsSync(`${dest}.update`));
});

test('the self-update swap restores the old app when placing the new one fails', () => {
  const { dest, source, copyRun } = swapFixture();
  const originalRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (from === `${dest}.update` && to === dest) throw new Error('rename failed');
    return originalRename(from, to);
  };
  try {
    assert.throws(() => swapAppBundle(dest, source, copyRun), /previous app was restored/);
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(markerIn(dest), 'old');
  assert.ok(!fs.existsSync(`${dest}.old`) && !fs.existsSync(`${dest}.update`));
});

test('the self-update swap keeps the old app in place when moving it aside fails', () => {
  const { dest, source, copyRun } = swapFixture();
  const originalRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (from === dest && to === `${dest}.old`) throw new Error('rename failed');
    return originalRename(from, to);
  };
  try {
    assert.throws(() => swapAppBundle(dest, source, copyRun), /could not be moved aside/);
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(markerIn(dest), 'old');
  assert.ok(!fs.existsSync(`${dest}.old`) && !fs.existsSync(`${dest}.update`));
});

test('the self-update swap recovers old and staged leftovers from an interrupted run', () => {
  const { dest, source, copyRun } = swapFixture({ staleOld: true, staleUpdate: true });
  swapAppBundle(dest, source, copyRun);
  assert.equal(markerIn(dest), 'new');
  assert.ok(!fs.existsSync(`${dest}.old`) && !fs.existsSync(`${dest}.update`));
});

test('an update download that stalls fails at its deadline instead of holding the update lock forever', { timeout: 3000 }, async () => {
  const http = require('node:http'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { download } = require('../src/mac-update.cjs');
  const server = http.createServer(() => {}).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-update-'));
  try {
    await assert.rejects(download(`http://127.0.0.1:${server.address().port}/update.dmg`, path.join(dir, 'update.dmg'), { timeoutMs: 100 }), /timed out/);
  } finally { server.closeAllConnections(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
