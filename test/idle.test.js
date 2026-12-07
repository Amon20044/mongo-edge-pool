import test from 'node:test';
import assert from 'node:assert/strict';
import { createIdleShutdown } from '../dist/index.js';
import { fakeTimers, tick } from './helpers.js';

test('closes once after the quiet period, never while work runs', async () => {
  const timers = fakeTimers();
  let closes = 0;
  const idle = createIdleShutdown({ idleMs: 60000, close: async () => (closes += 1), ...timers, random: () => 0.5 });

  idle.begin();
  idle.begin();
  idle.end();
  assert.equal(timers.pending.size, 0, 'no close timer while work still runs');
  idle.end();
  assert.equal(timers.pending.size, 1, 'armed when the last unit of work ends');
  assert.equal([...timers.pending.values()][0].ms, 66000, 'idleMs plus jitter (here +10%)');

  idle.begin(); // new work before the timer fires: cancelled
  assert.equal(timers.pending.size, 0);
  idle.end();
  await timers.fireAll();
  assert.equal(closes, 1);
  assert.deepEqual(idle.stats(), { active: 0, armed: false, closing: false, closes: 1 });
  await timers.fireAll();
  assert.equal(closes, 1, 'nothing armed after a close: the object can hibernate');
});

test('work arriving during a close waits for it, then runs', async () => {
  const timers = fakeTimers();
  const log = [];
  let finishClose;
  const idle = createIdleShutdown({
    idleMs: 1000,
    close: () =>
      new Promise((resolve) => {
        log.push('close started');
        finishClose = () => {
          log.push('close finished');
          resolve();
        };
      }),
    ...timers,
  });
  await idle.run(async () => log.push('request 1'));
  const closing = timers.fireAll();
  const second = idle.run(async () => log.push('request 2'));
  await tick();
  assert.deepEqual(log, ['request 1', 'close started'], 'request 2 has not started on a closing connection');
  finishClose();
  await closing;
  await second;
  assert.deepEqual(log, ['request 1', 'close started', 'close finished', 'request 2']);
});

test('a failed close is reported and does not stop later closes', async () => {
  const timers = fakeTimers();
  const errors = [];
  let attempts = 0;
  const idle = createIdleShutdown({
    idleMs: 10,
    close: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('boom');
    },
    onError: (e) => errors.push(e.message),
    ...timers,
  });
  await idle.run(async () => {});
  await timers.fireAll();
  await idle.run(async () => {});
  await timers.fireAll();
  assert.deepEqual(errors, ['boom']);
  assert.equal(idle.stats().closes, 1);
});

test('run() counts work that throws, and re-arms after it', async () => {
  const timers = fakeTimers();
  const idle = createIdleShutdown({ idleMs: 10, close: async () => {}, ...timers });
  await assert.rejects(idle.run(async () => {
    assert.equal(idle.active, 1);
    throw new Error('work failed');
  }));
  assert.equal(idle.active, 0);
  assert.equal(timers.pending.size, 1);
});

test('validates its options', () => {
  assert.throws(() => createIdleShutdown({ idleMs: 0, close: async () => {} }), RangeError);
  assert.throws(() => createIdleShutdown({ idleMs: 10 }), TypeError);
});
