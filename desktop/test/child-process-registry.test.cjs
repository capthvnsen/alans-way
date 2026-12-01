'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { trackChild, killTrackedChildren, trackedChildCount } = require('../src/child-process-registry.cjs');

test('quit children are tracked by exact handle, released on close or error, and killed without waiting', () => {
  const fake = () => Object.assign(new EventEmitter(), { kills: 0, kill() { this.kills++; return true; } });
  const closed = trackChild(fake());
  assert.equal(trackedChildCount(), 1);
  closed.emit('close');
  assert.equal(trackedChildCount(), 0);

  const failed = trackChild(fake());
  assert.equal(trackedChildCount(), 1);
  failed.emit('error', new Error('spawn failed'));
  assert.equal(trackedChildCount(), 0);

  const running = trackChild(fake());
  const other = trackChild(fake());
  assert.equal(trackedChildCount(), 2);
  assert.equal(killTrackedChildren(), 2);
  assert.equal(running.kills, 1);
  assert.equal(other.kills, 1);
  assert.equal(trackedChildCount(), 0);
});
