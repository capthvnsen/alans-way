const fs = require('node:fs');
const path = require('node:path');

function pdfUrlTitle(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:', 'file:'].includes(url.protocol)) return '';
    const leaf = url.pathname.split('/').pop() || '';
    if (!/\.pdf$/i.test(leaf)) return '';
    try { return decodeURIComponent(leaf).slice(0, 500); }
    catch { return leaf.slice(0, 500); }
  } catch { return ''; }
}
// Chromium chooses the local MIME type by extension. Require both the real
// path's .pdf extension and magic bytes; never load sender-controlled markup.
function pdfFile(file) {
  let fd;
  try {
    if (typeof file !== 'string' || !path.isAbsolute(file) || !/\.pdf$/i.test(file)) return '';
    const real = fs.realpathSync(file);
    if (!/\.pdf$/i.test(real) || !fs.statSync(real).isFile()) return '';
    fd = fs.openSync(real, 'r');
    const magic = Buffer.alloc(5);
    return fs.readSync(fd, magic, 0, 5, 0) === 5 && magic.toString('ascii') === '%PDF-' ? real : '';
  } catch { return ''; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
module.exports = { pdfFile, pdfUrlTitle };
