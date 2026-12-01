'use strict';
// Electron prefixes invoke() rejections with the channel and an inner error
// class. People should see only the actionable message.
function ipcErrorMessage(error) {
  const message = typeof error?.message === 'string' ? error.message : String(error?.message || error);
  return message.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, '');
}
if (typeof module !== 'undefined' && module.exports) module.exports = { ipcErrorMessage };
else if (typeof window === 'object') window.ipcErrorMessage = ipcErrorMessage;
