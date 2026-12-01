'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ipcErrorMessage } = require('../src/ipc-error.js');

test('ipcErrorMessage strips the standard Electron invoke prefix', () => {
  const error = new Error("Error invoking remote method 'unified:command': Error: Could not save that message. Try again.");
  assert.equal(ipcErrorMessage(error), 'Could not save that message. Try again.');
});

test('ipcErrorMessage tolerates named errors and missing error names after the channel', () => {
  assert.equal(
    ipcErrorMessage(new Error("Error invoking remote method 'workspace:command': TypeError: The server did not answer")),
    'The server did not answer',
  );
  assert.equal(
    ipcErrorMessage(new Error("Error invoking remote method 'workspace:command': Telegram is offline")),
    'Telegram is offline',
  );
});

test('ipcErrorMessage leaves ordinary messages untouched', () => {
  assert.equal(ipcErrorMessage(new Error('Could not save that message.')), 'Could not save that message.');
  assert.equal(ipcErrorMessage('plain failure'), 'plain failure');
});
