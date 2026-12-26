import assert from 'node:assert/strict';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openIPCFile, openIPCFileAsync, tableFromArrays, tableToIPC } from 'arrow-typescript';

const runs = Number(process.env.RUNS ?? 11);
if (!Number.isInteger(runs) || runs < 3) throw new RangeError('Use at least three measured runs');

const rows = 16384;
const parts = Array.from({ length: 8 }, (_, batch) => {
  const id = Int32Array.from({ length: rows }, (_, i) => i + batch * rows);
  const columns = { id };
  for (let i = 0; i < 22; ++i) {
    columns['label_' + i] = Array.from(id, n => n % 19 ? 'region-' + i + '-' + (n % 1024) : null);
  }
  columns.amount = Float64Array.from(id, n => n / 100);
  return tableFromArrays(columns);
});
const table = parts[0].concat(...parts.slice(1));
const options = { columns: ['amount', 'id'] };
const index = parts.length - 1;
const expected = table.batches[index].select(options.columns);

async function measure(handle, compression) {
  const { size } = await handle.stat();
  let requests, bytes;
  async function readAt(offset, length) {
    requests++;
    bytes += length;
    const result = Buffer.allocUnsafe(length);
    for (let pos = 0; pos < length;) {
      const { bytesRead } = await handle.read(result, pos, length - pos, offset + pos);
      if (!bytesRead) throw new Error('Unexpected EOF');
      pos += bytesRead;
    }
    return result;
  }
  const methods = [
    ['fullFile', async () => openIPCFile(await readAt(0, size), options).readBatch(index)],
    ['ranges', async () => (await openIPCFileAsync({ size, readAt }, options)).readBatch(index)],
  ];
  const results = {};
  for (const [name, run] of methods) {
    requests = bytes = 0;
    const batch = await run();
    assert.deepEqual(batch.schema, expected.schema);
    for (const field of options.columns) {
      assert.deepEqual(batch.getChild(field).toArray(), expected.getChild(field).toArray());
    }
    results[name] = { bytes, requests, samples: [] };
  }
  for (let round = -4; round < runs; ++round) {
    for (const [name, run] of methods.reverse()) {
      requests = bytes = 0;
      const start = performance.now();
      const batch = await run();
      const elapsed = performance.now() - start;
      assert.equal(bytes, results[name].bytes);
      assert.equal(requests, results[name].requests);
      assert.equal(batch.numRows, rows);
      assert.deepEqual(batch.get(rows - 1), expected.get(rows - 1));
      if (round >= 0) results[name].samples.push(elapsed);
    }
  }
  for (const result of Object.values(results)) {
    const times = result.samples.sort((a, b) => a - b);
    result.medianMs = times[Math.floor(runs / 2)];
    result.p95Ms = times[Math.ceil(runs * 0.95) - 1];
    delete result.samples;
  }
  console.log(JSON.stringify({ name: 'ranges/' + (compression ?? 'plain'), runs, ...results }));
}

const dir = await mkdtemp(join(tmpdir(), 'ipc-ranges-'));
try {
  const path = join(dir, 'wide.arrow');
  for (const compression of [undefined, 'lz4', 'zstd']) {
    await writeFile(path, tableToIPC(table, 'file', { compression }));
    const handle = await open(path, 'r');
    try {
      await measure(handle, compression);
    } finally {
      await handle.close();
    }
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
