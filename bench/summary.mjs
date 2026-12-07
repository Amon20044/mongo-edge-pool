#!/usr/bin/env node
// Prints Markdown tables from benchmark result files, for a CI job summary or the docs.
//
//   node bench/summary.mjs                       newest connect-vs-pool and overflow in bench/results/
//   node bench/summary.mjs bench/results/reference/*.json

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { RESULTS_DIR, markdownTable } from './lib.mjs';

function newest(prefix) {
  let best = null;
  for (const name of readdirSync(RESULTS_DIR)) {
    if (!name.startsWith(`${prefix}-`) || !name.endsWith('.json')) continue;
    const file = join(RESULTS_DIR, name);
    const mtime = statSync(file).mtimeMs;
    if (!best || mtime > best.mtime) best = { file, mtime };
  }
  return best?.file ?? null;
}

const files = process.argv.length > 2 ? process.argv.slice(2) : ['connect-vs-pool', 'overflow', 'remote'].map(newest).filter(Boolean);
if (!files.length) {
  console.log('No benchmark results found.');
  process.exit(0);
}

const out = [];
for (const file of files) {
  const result = JSON.parse(readFileSync(file, 'utf8'));
  const env = result.environment ?? {};
  const where = [env.cpuModel && `${env.cpuModel} × ${env.cpuCount}`, env.os, `Node ${env.node}`, env.mongodbServer && `MongoDB ${env.mongodbServer}`, env.mongodbDriver && `driver ${env.mongodbDriver}`, env.gitCommit && `commit ${env.gitCommit.slice(0, 7)}${env.gitDirty ? ' (dirty)' : ''}`].filter(Boolean).join(', ');

  if (result.benchmark === 'connect-vs-pool') {
    const p = result.parameters;
    out.push(`### Connect per request vs shared client vs pool host\n`);
    const a = p.modeA ? ` (mode A: ${p.modeA.durationSeconds} s after ${p.modeA.warmupSeconds} s, to stay within the ephemeral ports)` : '';
    out.push(`${where}. ${p.durationSeconds} s measured after ${p.warmupSeconds} s warm-up per case${a}; pool host maxInFlight ${p.maxInFlight}.\n`);
    const failed = result.cases.filter((c) => c.setupError);
    if (failed.length) out.push(`Setup failed for: ${failed.map((c) => `${c.mode} ${c.op} c=${c.concurrency} (${c.setupError})`).join('; ')}.\n`);
    out.push(
      markdownTable(
        result.cases.filter((c) => !c.setupError).map((c) => ({
          mode: `${c.mode}: ${c.modeName}`,
          op: c.op,
          c: c.concurrency,
          rps: c.rps,
          p50: c.latencyMs.p50,
          p95: c.latencyMs.p95,
          p99: c.latencyMs.p99,
          refused: c.refused,
          errors: c.errors,
          created: c.connections.createdTotal,
          perReq: c.connections.createdPerOkRequest,
          peak: c.connections.peakOpenAboveBaseline,
        })),
        [
          { key: 'mode', label: 'Mode', align: 'left' },
          { key: 'op', label: 'Op', align: 'left' },
          { key: 'c', label: 'Concurrency' },
          { key: 'rps', label: 'Req/s' },
          { key: 'p50', label: 'p50 ms' },
          { key: 'p95', label: 'p95 ms' },
          { key: 'p99', label: 'p99 ms' },
          { key: 'refused', label: 'Refused (503)' },
          { key: 'errors', label: 'Errors' },
          { key: 'created', label: 'Connections created' },
          { key: 'perReq', label: 'Created per request' },
          { key: 'peak', label: 'Peak open' },
        ]
      )
    );
  } else if (result.benchmark === 'overflow') {
    const p = result.parameters;
    out.push(`### Progressive overflow and scale to zero\n`);
    out.push(`${where}. Pool size ${p.pool.size}, maxInFlight ${p.pool.maxInFlight} per object, idleMs ${p.pool.idleMs}, ${p.handler}, ${p.stepSeconds} s per step.\n`);
    out.push(
      markdownTable(
        result.steps.map((s) => ({ ...s, served: Object.entries(s.servedBy).map(([k, v]) => `${k} ${Math.round((100 * v) / s.responses)}%`).join(', ') })),
        [
          { key: 'concurrency', label: 'Clients' },
          { key: 'rps', label: 'OK req/s' },
          { key: 'awakeMax', label: 'Objects awake (max)' },
          { key: 'awakeAtEnd', label: 'Awake at step end' },
          { key: 'overflowPct', label: 'Overflow %' },
          { key: 'busyPct', label: '503 %' },
          { key: 'p50', label: 'p50 ms' },
          { key: 'p95', label: 'p95 ms' },
          { key: 'openMax', label: 'Open connections (max)' },
          { key: 'served', label: 'Served by', align: 'left' },
        ]
      )
    );
    if (result.lifecycle) {
      out.push('\nWhen each object opened and closed its client:\n');
      out.push(
        markdownTable(result.lifecycle, [
          { key: 'object', label: 'Object', align: 'left' },
          { key: 'type', label: 'Event', align: 'left' },
          { key: 'atS', label: 'At (s)' },
          { key: 'clients', label: 'Clients at the time' },
        ])
      );
    }
    out.push('\nAfter the load stopped:\n');
    out.push(
      markdownTable(result.afterStop.timeline, [
        { key: 'afterStopS', label: 'Seconds after stop' },
        { key: 'awake', label: 'Objects awake' },
        { key: 'awakeObjects', label: 'Which', align: 'left' },
        { key: 'openConnections', label: 'Open connections' },
      ])
    );
  } else if (result.benchmark === 'remote') {
    const s = result.summary;
    out.push(`### Remote: ${result.parameters.method} ${result.parameters.url}\n`);
    out.push(`${s.offeredRps} req/s offered for ${result.parameters.durationSeconds} s. OK ${s.ok}, skipped ${s.skipped}, statuses ${JSON.stringify(s.statusCodes)}.\n`);
    out.push(`Latency p50 ${s.latencyMs.p50} ms, p95 ${s.latencyMs.p95} ms, p99 ${s.latencyMs.p99} ms. Overflow ${s.serverTiming.overflowRatePct}%. object;dur p50 ${s.serverTiming.objectDurMs.p50} ms.`);
  } else continue;
  out.push('');
}
console.log(out.join('\n'));
