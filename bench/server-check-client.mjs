#!/usr/bin/env node
// mongoEdgeHttp against a live mep-server: results, writes, errors, refusals.
//   MEP_URL=http://127.0.0.1:8787 MEP_TOKEN=… node bench/server-check-client.mjs
import assert from 'node:assert/strict';
import { BSON } from 'mongodb';
import { mongoEdgeHttp } from '../dist/http/index.js';
const edge = mongoEdgeHttp({ url: process.env.MEP_URL ?? 'http://127.0.0.1:8787', token: process.env.MEP_TOKEN, bson: BSON, timeoutMs: 5000 });
const items = edge.db('mep_playground').collection('items'), events = edge.db('mep_playground').collection('events');
assert.equal((await items.findOne({ _id: 9 }))._id, 9); console.log('findOne ok');
const page = await items.find({ team: 4 }, { sort: { n: 1 }, limit: 3, projection: { n: 1 } }); assert.deepEqual(page.map((d) => d.n), [4, 54, 104]); console.log('find sort/limit/projection ok');
assert.equal(await items.countDocuments({ team: 4 }), 100); console.log('countDocuments ok');
const agg = await items.aggregate([{ $match: { team: 4 } }, { $group: { _id: null, n: { $sum: 1 } } }]); assert.equal(agg[0].n, 100); console.log('aggregate ok');
const id = `cli-${Date.now()}`;
assert.equal((await events.insertOne({ _id: id, at: new Date() })).insertedId, id); console.log('insertOne ok');
const dup = await events.insertOne({ _id: id }).catch((e) => e); assert.equal(dup.code, 11000); console.log('duplicate key → code 11000');
assert.equal((await events.updateOne({ _id: id }, { $set: { done: true } })).modifiedCount, 1); console.log('updateOne ok');
assert.equal((await events.deleteOne({ _id: id })).deletedCount, 1); console.log('deleteOne ok');
const denied = await edge.db('admin').collection('x').findOne({}).catch((e) => e); assert.equal(denied.name, 'MongoEdgeForbidden'); console.log('scope enforced (403)');
const bad = await mongoEdgeHttp({ url: process.env.MEP_URL ?? 'http://127.0.0.1:8787', token: 'wrong', bson: BSON }).db('mep_playground').collection('items').findOne({}).catch((e) => e); assert.equal(bad.name, 'MongoEdgeAuthError'); console.log('bad token rejected (401)');
console.log('client checks passed', JSON.stringify(edge.stats()));
