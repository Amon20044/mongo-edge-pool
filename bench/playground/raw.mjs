// Database ceiling without MEP: one driver client, N closed-loop workers, through the same path.
//   node bench/playground/raw.mjs --conc 450 --sec 15 [--target atlas]
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { MongoClient } from 'mongodb';
const { values: a } = parseArgs({ options: { conc: { type: 'string', default: '450' }, sec: { type: 'string', default: '15' }, target: { type: 'string', default: 'm0' } } });
let uri;
if (a.target === 'm0') uri = JSON.parse(readFileSync(new URL('./.data/m0.json', import.meta.url))).uri;
else { const raw = readFileSync(new URL('../../../Backend/.env.staging', import.meta.url), 'utf8').split('\n').find((l) => l.startsWith('MONGODB_URL=')).slice(12).replace(/^"|"$/g, ''); const u = new URL(raw); u.pathname = '/mep_playground'; uri = u.toString(); }
const conc = Number(a.conc), sec = Number(a.sec);
const c = await new MongoClient(uri, { maxPoolSize: conc, maxConnecting: 8, waitQueueTimeoutMS: 30000 }).connect();
const items = c.db('mep_playground').collection('items');
const lat = []; let ok = 0, err = 0; const errs = {};
const end = performance.now() + sec * 1000;
await Promise.all(Array.from({ length: conc }, async () => { while (performance.now() < end) { const t = performance.now(); try { await items.findOne({ _id: Math.floor(Math.random() * 5000) }); ok++; lat.push(performance.now() - t); } catch (e) { err++; errs[e.message.slice(0, 60)] = (errs[e.message.slice(0, 60)] ?? 0) + 1; } } }));
lat.sort((x, y) => x - y);
const p = (q) => Math.round(lat[Math.floor(q * lat.length)] ?? -1);
console.log(`raw driver conc ${conc}: ${(ok / sec).toFixed(1)} ops/s, errors ${err}, latency p50/p95/p99 ${p(0.5)}/${p(0.95)}/${p(0.99)} ms`, Object.keys(errs).length ? errs : '');
await c.close();
