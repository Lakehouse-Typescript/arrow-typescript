import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { openIPCFileAsync, tableFromArrays, tableToIPC } from 'arrow-typescript';

const runs = Number(process.env.RUNS ?? 11);
if (!Number.isInteger(runs) || runs < 3) throw new RangeError('Use at least three measured runs');
const latencyMs = 5;
const baseline = process.env.ARROW_BASELINE
  ? (await import(pathToFileURL(process.env.ARROW_BASELINE).href)).openIPCFileAsync
  : (source, options) => openIPCFileAsync(source, { ...options, maxConcurrentReads: 1 });

const rows = 65536;
const table = tableFromArrays(Object.fromEntries(Array.from({ length: 24 }, (_, i) =>
  ['c' + i, Int32Array.from({ length: rows }, (_, n) => (n + i) % 1000)])));
const columns = Array.from({ length: 12 }, (_, i) => 'c' + (22 - i * 2));
const expected = table.batches[0].select(columns);

for (const compression of [undefined, 'lz4', 'zstd']) {
  const bytes = tableToIPC(table, 'file', { compression });
  const reads = [];
  let active = 0, peak = 0;
  const source = {
    size: bytes.length,
    async readAt(offset, length) {
      reads.push([offset, length]);
      peak = Math.max(peak, ++active);
      await delay(latencyMs);
      active--;
      return bytes.slice(offset, offset + length);
    },
  };
  const methods = [
    ['serial', await baseline(source, { columns })],
    ['parallel', await openIPCFileAsync(source, { columns })],
  ];
  const samples = { serial: [], parallel: [] };
  let ranges;
  for (let round = -4; round < runs; round++) {
    for (const [name, file] of methods.reverse()) {
      reads.length = peak = 0;
      const start = performance.now();
      const batch = await file.readBatch(0);
      const elapsed = performance.now() - start;
      assert.equal(peak, name === 'serial' ? 1 : 4);
      ranges ??= reads.slice();
      assert.deepEqual(reads, ranges);
      assert.equal(reads.length, columns.length + 1);
      if (round === -4) {
        assert.deepEqual(batch.schema, expected.schema);
        for (const key of columns) assert.deepEqual(batch.getChild(key).toArray(), expected.getChild(key).toArray());
      }
      assert.deepEqual(batch.get(rows - 1), expected.get(rows - 1));
      if (round >= 0) samples[name].push(elapsed);
    }
  }
  const timings = {};
  for (const [name, times] of Object.entries(samples)) {
    times.sort((a, b) => a - b);
    timings[name] = { medianMs: times[Math.floor(runs / 2)], p95Ms: times[Math.ceil(runs * 0.95) - 1] };
  }
  const bytesRead = ranges.reduce((sum, [, length]) => sum + length, 0);
  console.log(JSON.stringify({ compression: compression ?? 'plain', runs, latencyMs, bytesRead, requests: ranges.length, timings }));
}
