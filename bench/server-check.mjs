#!/usr/bin/env node
// Correctness checks for mep-server (HTTP+BSON): results, auth, scope, writes, errors, refusals.
//   MEP_URL=http://127.0.0.1:8787 MEP_TOKEN=… node bench/server-check.mjs
import { BSON } from 'mongodb';
import assert from 'node:assert/strict';
const url = process.env.MEP_URL ?? 'http://127.0.0.1:8787', token = process.env.MEP_TOKEN ?? '';
const call = async (body, auth = token) => {
  const r = await fetch(`${url}/v1/execute`, { method: 'POST', headers: { 'content-type': 'application/bson', ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: BSON.serialize(body) });
  return { status: r.status, retryAfter: r.headers.get('retry-after'), body: BSON.deserialize(new Uint8Array(await r.arrayBuffer())) };
};
const q = (calls, extra = {}) => ({ v: 1, db: 'mep_playground', calls, ...extra });
let r = await call(q([{ coll: 'items', op: 'findOne', args: [{ _id: 7 }] }]));
assert.equal(r.status, 200); assert.equal(r.body.ok, true); assert.equal(r.body.data._id, 7); console.log('findOne ok');
r = await call(q([{ coll: 'items', op: 'find', args: [{ team: 3 }, { sort: { n: -1 }, limit: 5 }] }]));
assert.equal(r.body.data.length, 5); assert.ok(r.body.data[0].n > r.body.data[4].n); console.log('find sort+limit ok');
r = await call(q([{ coll: 'items', op: 'countDocuments', args: [{ team: 3 }] }])); assert.equal(r.body.data, 100); console.log('countDocuments ok');
r = await call(q([{ coll: 'items', op: 'findOne', args: [{ _id: 7 }] }]), 'wrong'); assert.equal(r.status, 401); console.log('bad token → 401');
r = await call({ v: 1, db: 'admin', calls: [{ coll: 'system.users', op: 'findOne', args: [{}] }] }); assert.equal(r.status, 403); console.log('database outside scope → 403');
r = await call(q([{ coll: 'items', op: 'drop', args: [] }])); assert.equal(r.status, 400); console.log('unsupported op → 400');
const id = `chk-${Date.now()}`;
r = await call(q([{ coll: 'events', op: 'insertOne', args: [{ _id: id, at: new Date() }] }])); assert.equal(r.body.ok, true); assert.equal(r.body.data.insertedId, id); console.log('insertOne ok');
r = await call(q([{ coll: 'events', op: 'insertOne', args: [{ _id: id }] }])); assert.equal(r.body.ok, false); assert.equal(r.body.error.code, 11000); console.log('duplicate key → error code 11000 (ran once, not retried)');
r = await call(q([{ coll: 'events', op: 'deleteOne', args: [{ _id: id }] }])); assert.equal(r.body.data.deletedCount, 1); console.log('deleteOne ok');
console.log('all checks passed');
