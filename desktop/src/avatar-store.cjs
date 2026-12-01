const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const LIMIT = 40;
const AVATAR_SCHEME = 'hw-avatar';
const AVATAR_FILE_PREFIX = 'avatar-file:';
const IMAGE_EXTENSIONS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const IMAGE_MIMES = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };
const { normalizeTint } = require('./avatars.js');
function normalizeEyes(value) {
  const number = (value, fallback, min, max) => Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
  const point = (value, x) => ({ x: number(value?.x, x, 0, 1), y: number(value?.y, 0.4, 0, 1), scaleX: number(value?.scaleX, 1, 0.5, 1.5),
    scaleY: number(value?.scaleY, 1, 0.5, 1.5), rotate: number(value?.rotate, 0, -45, 45) });
  const travel = (edge, fallback) => number(value?.travel?.[edge], fallback, 0, 0.05);
  return { enabled: value?.enabled === true, left: point(value?.left, 0.4), right: point(value?.right, 0.6),
    radius: number(value?.radius, 0.025, 0.005, 0.12), aspect: number(value?.aspect, 1.6, 0.5, 3), style: value?.style === 'obsidian' ? 'obsidian' : 'classic',
    travel: { left: travel('left', 0.02), right: travel('right', 0.02), up: travel('up', 0.012), down: travel('down', 0.016) } };
}

function parseImageDataUrl(stored) {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,(.+)$/.exec(stored || '');
  if (!match || !IMAGE_EXTENSIONS[match[1]]) return null;
  return { mime: match[1], data: Buffer.from(match[2], 'base64') };
}

function writeFileAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    try { const dir = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); } } catch {}
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw error;
  }
}

function createAvatarStore({ root, nativeImage, dialog, getWindow, getPreferences, fileRoot = '' }) {
  const avatarDir = fileRoot ? path.join(fileRoot, 'avatars') : '';
  const verifiedFiles = new Set();
  const storedRefs = new Map();
  let builtins;
  function library() {
    if (!builtins) {
      const manifest = JSON.parse(fs.readFileSync(path.join(root, '../assets/avatars/manifest.json'), 'utf8'));
      builtins = manifest.map(item => ({ id: item.id, name: item.name, builtIn: true, cutout: item.cutout === true,
        dataUrl: `../assets/avatars/${path.basename(item.file)}`, eyes: normalizeEyes(item.eyes) }));
    }
    return [...builtins, ...(getPreferences().avatarLibrary || [])];
  }
  // State goes to two renderers on every change, so images stay out of it:
  // they are served once per id by the hw-avatar protocol and cached by the
  // renderer.
  function publicLibrary() {
    return library().map(item => item.builtIn ? item : { ...item, dataUrl: `${AVATAR_SCHEME}://library/${item.id}` });
  }
  const botVersions = new Map();
  function publicBots() {
    return (getPreferences().bots || []).map(bot => {
      if (!bot.avatar) { botVersions.delete(bot.id); return bot; }
      let known = botVersions.get(bot.id);
      if (known?.avatar !== bot.avatar) { known = { avatar: bot.avatar, version: crypto.createHash('sha1').update(bot.avatar).digest('hex').slice(0, 10) }; botVersions.set(bot.id, known); }
      return { ...bot, avatar: `${AVATAR_SCHEME}://bot/${bot.id}?v=${known.version}` };
    });
  }
  function readStoredImage(stored) {
    const inline = parseImageDataUrl(stored);
    if (inline) return inline;
    const match = /^avatar-file:([0-9a-f]{64})\.(png|jpg|webp)$/.exec(stored || '');
    if (!match || !avatarDir) return null;
    try { return { mime: IMAGE_MIMES[match[2]], data: fs.readFileSync(path.join(avatarDir, `${match[1]}.${match[2]}`)) }; }
    catch { return null; }
  }
  function storeDataUrl(dataUrl, image = parseImageDataUrl(dataUrl)) {
    if (!image || !avatarDir) return '';
    const extension = IMAGE_EXTENSIONS[image.mime];
    const name = `${crypto.createHash('sha256').update(image.data).digest('hex')}.${extension}`;
    const file = path.join(avatarDir, name);
    fs.mkdirSync(avatarDir, { recursive: true, mode: 0o700 });
    if (!verifiedFiles.has(name)) {
      let current = null;
      try { current = fs.readFileSync(file); } catch {}
      if (!current?.equals(image.data)) writeFileAtomic(file, image.data);
      if (!fs.readFileSync(file).equals(image.data)) return '';
      verifiedFiles.add(name);
    }
    return `${AVATAR_FILE_PREFIX}${name}`;
  }
  function externalizeDataUrl(dataUrl, required = false) {
    // Telegram re-sends the same avatars on every catalog poll; skip the decode and hash for ones already stored.
    const known = storedRefs.get(dataUrl);
    if (known) return known;
    const image = parseImageDataUrl(dataUrl);
    if (!image) return dataUrl;
    let stored = '';
    try { stored = storeDataUrl(dataUrl, image); } catch {}
    if (stored) { if (storedRefs.size > 500) storedRefs.clear(); storedRefs.set(dataUrl, stored); return stored; }
    if (required) throw new Error('The avatar image could not be stored. Check that app data is writable.');
    return dataUrl;
  }
  function migrate() {
    const prefs = getPreferences();
    if (!prefs || !avatarDir) return false;
    let changed = false;
    for (const bot of prefs.bots || []) {
      const avatar = externalizeDataUrl(bot?.avatar);
      if (avatar !== bot.avatar) { bot.avatar = avatar; changed = true; }
    }
    for (const item of prefs.avatarLibrary || []) {
      const dataUrl = externalizeDataUrl(item?.dataUrl);
      if (dataUrl !== item.dataUrl) { item.dataUrl = dataUrl; changed = true; }
    }
    return changed;
  }
  function prepareBot(bot) {
    const avatar = externalizeDataUrl(bot?.avatar);
    return avatar === bot?.avatar ? bot : { ...bot, avatar };
  }
  function imageFor(href) {
    let url;
    try { url = new URL(href); } catch { return null; }
    if (url.protocol !== `${AVATAR_SCHEME}:`) return null;
    const id = decodeURIComponent(url.pathname.replace(/^\//, ''));
    const prefs = getPreferences();
    const stored = url.hostname === 'library' ? prefs.avatarLibrary?.find(item => item.id === id)?.dataUrl
      : url.hostname === 'bot' ? prefs.bots?.find(bot => bot.id === id)?.avatar : '';
    return readStoredImage(stored);
  }
  function set(value) {
    const prefs = getPreferences(), id = String(value.id);
    if (!prefs.bots.some(bot => bot.id === id)) throw new Error('Choose a Telegram bot first.');
    if (value.selectedId !== 'telegram' && !library().some(item => item.id === value.selectedId)) throw new Error('Choose an available avatar.');
    prefs.avatarPreferences ||= {};
    prefs.avatarPreferences[id] = { selectedId: value.selectedId, eyes: normalizeEyes(value.eyes), tint: normalizeTint(value.tint) };
  }
  async function importFiles() {
    const prefs = getPreferences();
    const accountId = prefs.accountId;
    const result = await dialog.showOpenDialog(getWindow(), { title: 'Import bot avatars', properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }] });
    if (result.canceled) return;
    const existing = prefs.avatarLibrary || [];
    if (existing.length + result.filePaths.length > LIMIT) throw new Error(`Keep up to ${LIMIT} imported avatars. Remove one before importing more.`);
    const imported = [];
    for (const file of result.filePaths) {
      if (fs.statSync(file).size > 20 * 1024 * 1024) throw new Error('Choose images smaller than 20 MB.');
      const image = nativeImage.createFromPath(file);
      if (image.isEmpty()) throw new Error(`Could not read ${path.basename(file)}. Choose a PNG, JPEG or WebP image.`);
      const size = image.getSize(), edge = Math.min(size.width, size.height);
      const square = image.crop({ x: Math.floor((size.width - edge) / 2), y: Math.floor((size.height - edge) / 2), width: edge, height: edge });
      const dataUrl = square.resize({ width: Math.min(edge, 384), quality: 'best' }).toDataURL();
      imported.push({ id: `custom-${crypto.randomUUID()}`, name: path.basename(file, path.extname(file)).slice(0, 70), dataUrl: externalizeDataUrl(dataUrl, true), eyes: normalizeEyes(null) });
    }
    // Account switches while the native picker is open must not write into another account.
    if (accountId !== getPreferences().accountId) throw new Error('Telegram account changed. Import again in the current account.');
    prefs.avatarLibrary = [...existing, ...imported];
  }
  function remove(avatarId) {
    const prefs = getPreferences();
    if (library().some(item => item.id === avatarId && item.builtIn)) throw new Error('Built-in avatars stay in the gallery.');
    prefs.avatarLibrary = (prefs.avatarLibrary || []).filter(item => item.id !== avatarId);
    for (const [id, config] of Object.entries(prefs.avatarPreferences || {})) {
      if (config.selectedId === avatarId) delete prefs.avatarPreferences[id];
    }
  }
  return { library, publicLibrary, publicBots, imageFor, set, importFiles, remove, migrate, prepareBot };
}
module.exports = { createAvatarStore, normalizeEyes, AVATAR_SCHEME };
