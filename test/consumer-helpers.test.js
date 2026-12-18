import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planFromBudget, createIsolateOwner, forwardHop, MAX_FORWARD_HOPS, LOCATION_HINTS, readPoolConfig, MONITOR_SOCKETS } from '../dist/index.js';

// ── #19 location hints ──────────────────────────────────────────────────────────────────────────
test('LOCATION_HINTS has every hint Cloudflare accepts, apac-ne and apac-se included (#19)', () => {
  // https://developers.cloudflare.com/durable-objects/reference/data-location/ (checked 2026-12-18)
  assert.deepEqual([...LOCATION_HINTS].sort(), ['afr', 'apac', 'apac-ne', 'apac-se', 'eeur', 'enam', 'me', 'oc', 'sam', 'weur', 'wnam']);
  for (const hint of ['apac-se', 'apac-ne']) {
    const config = readPoolConfig({ POOL_LOCATION: hint });
    assert.equal(config.location, hint);
    assert.deepEqual(config.warnings, []);
  }
});

// ── #15 planFromBudget ──────────────────────────────────────────────────────────────────────────
test('planFromBudget derives the routing range per member (EGL API: 154 per member, pool 8, 3 lanes → 12)', () => {
  assert.equal(MONITOR_SOCKETS, 2);
  const plan = planFromBudget({ budget: 154, maxPoolSize: 8, reservedObjects: 3 });
  assert.deepEqual(plan, { objects: 12, maxPoolSize: 8, connections: 150, fits: true, warnings: [] });
  // EGL production: 242 per member, pool 20 → floor(242 / 22) − 3 = 8
  assert.equal(planFromBudget({ budget: 242, maxPoolSize: 20, reservedObjects: 3 }).objects, 8);
});

test('planFromBudget with scope cluster counts the monitors on every member (Atlas M0 and Flex)', () => {
  const plan = planFromBudget({ budget: 154, maxPoolSize: 8, reservedObjects: 3, scope: 'cluster', replicaSetMembers: 3 });
  // each object: 8 + 2 × 3 = 14 → floor(154 / 14) − 3 = 8
  assert.deepEqual(plan, { objects: 8, maxPoolSize: 8, connections: 154, fits: true, warnings: [] });
});

test('planFromBudget caps a huge budget and warns', () => {
  const plan = planFromBudget({ budget: 100_000, maxPoolSize: 8 });
  assert.equal(plan.objects, 64);
  assert.equal(plan.fits, true);
  assert.match(plan.warnings[0], /capped at 64/);
  assert.equal(planFromBudget({ budget: 100_000, maxPoolSize: 8, maxObjects: 8 }).objects, 8);
});

test('planFromBudget never throws: invalid or too-small input gives objects 0 and a warning', () => {
  for (const input of [
    { budget: 0, maxPoolSize: 8 },
    { budget: 'x', maxPoolSize: 8 },
    { budget: 154.5, maxPoolSize: 8 },
    { budget: 154, maxPoolSize: 0 },
    { budget: 154, maxPoolSize: 8, reservedObjects: -1 },
    { budget: 154, maxPoolSize: 8, scope: 'node' },
    { budget: 154, maxPoolSize: 8, objects: 0 },
    { budget: 39, maxPoolSize: 8, reservedObjects: 3 }, // 4 objects × 10 = 40 needed
  ]) {
    const plan = planFromBudget(input);
    assert.equal(plan.objects, 0, JSON.stringify(input));
    assert.equal(plan.maxPoolSize, 0);
    assert.equal(plan.fits, false);
    assert.equal(plan.warnings.length, 1);
  }
  assert.match(planFromBudget({ budget: 39, maxPoolSize: 8, reservedObjects: 3 }).warnings[0], /at least 40/);
  assert.equal(planFromBudget({ budget: 40, maxPoolSize: 8, reservedObjects: 3 }).objects, 1);
});

test('planFromBudget with a fixed range lowers the pool to fit (EGL auth: 2 objects)', () => {
  assert.deepEqual(planFromBudget({ budget: 40, maxPoolSize: 8, objects: 2 }), { objects: 2, maxPoolSize: 8, connections: 20, fits: true, warnings: [] });
  const lowered = planFromBudget({ budget: 12, maxPoolSize: 8, objects: 2 });
  assert.equal(lowered.maxPoolSize, 4);
  assert.equal(lowered.fits, true);
  assert.match(lowered.warnings[0], /lowered from 8 to 4/);
  const tooSmall = planFromBudget({ budget: 5, maxPoolSize: 8, objects: 2 });
  assert.equal(tooSmall.maxPoolSize, 1);
  assert.equal(tooSmall.fits, false);
  assert.equal(tooSmall.connections, 6);
  assert.match(tooSmall.warnings[0], /too small/);
});

// ── #18 createIsolateOwner ──────────────────────────────────────────────────────────────────────
test('createIsolateOwner: the first object owns the client, the others get its id (#18)', () => {
  const owner = createIsolateOwner();
  assert.equal(owner.owner, null);
  assert.equal(owner.claim('a'), null);
  assert.equal(owner.claim('b'), 'a');
  assert.equal(owner.claim('a'), null);
  assert.equal(owner.owner, 'a');
  assert.throws(() => owner.claim(''), TypeError);
});

test('createIsolateOwner: release frees the client for the next object to wake (scale to zero)', () => {
  const owner = createIsolateOwner();
  owner.claim('a');
  owner.release('b');
  assert.equal(owner.owner, 'a', 'only the owner can release');
  owner.release('a');
  assert.equal(owner.owner, null);
  assert.equal(owner.claim('b'), null, 'b now owns it instead of waking a');
  assert.equal(owner.claim('a'), 'b');
});

test('forwardHop: forwards below MAX_FORWARD_HOPS, then refuses (an evicted owner woke elsewhere)', () => {
  assert.equal(MAX_FORWARD_HOPS, 3);
  const forwarded = [];
  // Three isolates whose owners all point elsewhere: the call is forwarded 3 times, then refused.
  const call = (hops) => forwardHop(hops, () => { forwarded.push(hops); return call(hops + 1); }, () => 'refused');
  assert.equal(call(0), 'refused');
  assert.deepEqual(forwarded, [0, 1, 2]);
  assert.equal(forwardHop(Number.NaN, () => 'forward', () => 'refused'), 'refused');
});
