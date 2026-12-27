import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  dictionaryFromArray, openIPCFile, openIPCFileAsync, Table, tableFromArrays, tableFromRows, tableToIPC,
} from 'arrow-typescript';
import { decodeMessage, Meta, view } from '../dist/ipc-metadata.js';

function tracked(bytes) {
  const reads = [];
  return {
    size: bytes.length, reads,
    async readAt(offset, length) {
      assert.ok(offset >= 0 && length > 0 && offset + length <= bytes.length);
      reads.push([offset, length]);
      // An unaligned Node Buffer that owns only this range.
      const result = Buffer.alloc(length + 3).subarray(3);
      result.set(bytes.subarray(offset, offset + length));
      return result;
    },
  };
}

function footer(bytes) {
  const end = bytes.length - 10;
  const start = end - view(bytes).getInt32(end, true);
  return new Meta(view(bytes.subarray(start, end)));
}

function blocks(bytes, kind) {
  const meta = footer(bytes);
  const { start, length } = meta.vector(kind, 24);
  return Array.from({ length }, (_, i) => {
    const p = start + i * 24;
    const offset = Number(meta.data.getBigInt64(p, true));
    const header = meta.data.getInt32(p + 8, true);
    return { offset, header, body: offset + header, length: Number(meta.data.getBigInt64(p + 16, true)) };
  });
}

test('only the selected batch and column ranges are read, coalescing adjacent buffers', async () => {
  const part = id => tableFromArrays({
    id: Int32Array.of(id), label: ['ab'], payload: ['x'.repeat(1000000)], count: BigInt64Array.of(7n),
  });
  const bytes = tableToIPC(part(1).concat(part(2)), 'file');
  const source = tracked(bytes);
  const columns = ['count', 'label', 'id'];
  const pending = openIPCFileAsync(source, { columns });
  columns.length = 0;
  const file = await pending;
  const [, last] = blocks(bytes, 3);
  assert.equal(file.numRecordBatches, 2);
  assert.deepEqual(source.reads, [[0, 6], [bytes.length - 10, 10], [footer(bytes).data.byteOffset, footer(bytes).data.byteLength]]);
  source.reads.length = 0;
  assert.deepEqual((await file.readBatch(1)).toArray(), [{ count: 7n, label: 'ab', id: 2 }]);
  // The first read spans Int32, padding, UTF-8 offsets and the two UTF-8 bytes.
  assert.deepEqual(source.reads, [[last.offset, last.header], [last.body, 18], [last.body + last.length - 8, 8]]);
  source.reads.length = 0;
  for (const i of [-1, 2, 0.5, NaN]) await assert.rejects(file.readBatch(i), /index/);
  assert.deepEqual(source.reads, []);
});

test('skipped dictionaries and count-only reads fetch headers without any body bytes', async () => {
  const part = value => tableFromArrays({ text: dictionaryFromArray([value, null]), id: Int32Array.of(1, 2) });
  for (const compression of [undefined, 'lz4', 'zstd']) {
    const bytes = tableToIPC(part('a'.repeat(5000)).concat(part('b'.repeat(5000))), 'file', { compression });
    const source = tracked(bytes);
    const file = await openIPCFileAsync(source, { columns: [], maxDecodedBytes: 0 });
    const result = await file.readBatch(1);
    assert.equal(result.numRows, 2);
    assert.equal(result.numCols, 0);
    const dicts = blocks(bytes, 2);
    assert.equal(dicts.length, 2);
    assert.deepEqual(source.reads.slice(3), [...dicts, blocks(bytes, 3)[1]].map(b => [b.offset, b.header]));
  }
});

test('existing Arrow JS and legacy IPC files support full and projected range reads', async () => {
  for (const name of ['dictionary', 'legacy', 'union-v4']) {
    const bytes = readFileSync(new URL('./fixtures/' + name + '.file', import.meta.url));
    const expected = openIPCFile(bytes);
    for (const columns of [undefined, [], [expected.schema.fields.at(-1).name]]) {
      const file = await openIPCFileAsync(tracked(bytes), { columns });
      assert.equal(file.numRecordBatches, expected.numRecordBatches);
      for (let i = 0; i < file.numRecordBatches; i++) {
        const batch = expected.readBatch(i);
        assert.deepEqual((await file.readBatch(i)).toArray(), (columns ? batch.select(columns) : batch).toArray());
      }
    }
  }
});

test('schema-only, empty and zero-column batches do not need a body read', async () => {
  const empty = tableFromArrays({ id: new Int32Array(0) });
  for (const table of [new Table(empty.schema, []), empty, tableFromRows([{}, {}])]) {
    const bytes = tableToIPC(table, 'file');
    const file = await openIPCFileAsync(tracked(bytes));
    assert.deepEqual(file.schema, table.schema);
    assert.equal(file.numRecordBatches, table.batches.length);
    if (file.numRecordBatches) assert.deepEqual((await file.readBatch(0)).toArray(), table.toArray());
  }
});

test('absolute offsets beyond 4 GiB stay exact without allocating a large file', async () => {
  const bytes = tableToIPC(tableFromArrays({ id: Int32Array.of(42) }), 'file');
  const gap = 2 ** 32 + 8;
  const meta = footer(bytes);
  const p = meta.vector(3, 24).start;
  meta.data.setBigInt64(p, meta.data.getBigInt64(p, true) + BigInt(gap), true);
  const file = await openIPCFileAsync({
    size: bytes.length + gap,
    readAt(offset, length) {
      if (offset) {
        assert.ok(offset > gap);
        offset -= gap;
      }
      return bytes.subarray(offset, offset + length);
    },
  }, { columns: ['id'] });
  assert.deepEqual((await file.readBatch(0)).toArray(), [{ id: 42 }]);
});

test('rejects invalid source sizes, incomplete ranges and incorrect response types', async () => {
  for (const size of [-1, 0, 17, 20.5, NaN, 2 ** 53]) {
    await assert.rejects(openIPCFileAsync({ size, readAt: assert.fail }), /file size/);
  }
  for (const delta of [-1, 1]) {
    await assert.rejects(openIPCFileAsync({ size: 100, readAt: (p, n) => new Uint8Array(n + delta) }), /readAt length/);
  }
  await assert.rejects(openIPCFileAsync({ size: 100, readAt: () => 'invalid' }), /Uint8Array/);
  const bytes = tableToIPC(tableFromArrays({ a: ['hi'] }), 'file');
  const [block] = blocks(bytes, 3);
  let fail = true;
  const file = await openIPCFileAsync({
    size: bytes.length,
    async readAt(offset, length) {
      if (offset === block.body && fail) throw new Error('storage unavailable');
      return bytes.slice(offset, offset + length);
    },
  }, { columns: ['a'] });
  await assert.rejects(file.readBatch(0), /storage unavailable/);
  fail = false;
  assert.deepEqual((await file.readBatch(0)).toArray(), [{ a: 'hi' }]);
});

test('limits apply before range requests and skipped buffer descriptors still require valid bounds', async () => {
  const bytes = tableToIPC(tableFromArrays({ id: Int32Array.of(7), text: ['hello'] }), 'file');
  const source = tracked(bytes);
  await assert.rejects(openIPCFileAsync(source, { maxMetadataBytes: 1 }), /metadata limit/);
  assert.equal(source.reads.length, 2);
  await assert.rejects(openIPCFileAsync(source, { columns: ['missing'] }), /Unknown column/);
  const [block] = blocks(bytes, 3);
  for (const [options, error, reads] of [
    [{ maxBodyBytes: 0 }, /body limit/, 0],
    [{ maxDecodedBytes: 3 }, /decoded buffer limit/, 1],
  ]) {
    const file = await openIPCFileAsync(source, { ...options, columns: ['id'] });
    source.reads.length = 0;
    await assert.rejects(file.readBatch(0), error);
    assert.equal(source.reads.length, reads);
  }
  const { header } = decodeMessage(bytes.subarray(block.offset + 8, block.body));
  const buffers = header.vector(2, 16);
  header.data.setBigInt64(buffers.start + 16 * (buffers.length - 1), BigInt(block.length + 1), true);
  const file = await openIPCFileAsync(source, { columns: ['id'] });
  source.reads.length = 0;
  await assert.rejects(file.readBatch(0), /buffer bounds/);
  assert.deepEqual(source.reads, [[block.offset, block.header]]);
});

test('an invalid footer block cannot trigger an out-of-file request', async () => {
  const bytes = tableToIPC(tableFromArrays({ id: Int32Array.of(1) }), 'file');
  const meta = footer(bytes);
  const pos = meta.vector(3, 24).start;
  for (const offset of [-1n, BigInt(bytes.length), 2n ** 53n]) {
    meta.data.setBigInt64(pos, offset, true);
    const source = tracked(bytes);
    const file = await openIPCFileAsync(source);
    source.reads.length = 0;
    await assert.rejects(file.readBatch(0), /block bounds|invalid size or offset/);
    assert.deepEqual(source.reads, []);
  }
});

test('projected compressed buffers enforce the decoded limit on every read', async () => {
  const input = tableFromArrays({ a: new Int32Array(1000), b: new Int32Array(1000).fill(42) });
  for (const compression of ['lz4', 'zstd']) {
    const bytes = tableToIPC(input, 'file', { compression });
    const source = tracked(bytes);
    const file = await openIPCFileAsync(source, { columns: ['b'], maxDecodedBytes: 3999 });
    await assert.rejects(file.readBatch(0), /decoded buffer limit/);
    assert.equal(source.reads.length, 4); // file markers, footer and batch header only
    const ok = await openIPCFileAsync(tracked(bytes), { columns: ['b'], maxDecodedBytes: 4000 });
    assert.equal((await ok.readBatch(0)).getChild('b').get(999), 42);
  }
});

function wideTable() {
  const part = n => tableFromArrays(Object.fromEntries(Array.from({ length: 24 }, (_, i) =>
    ['v' + i, new Int32Array(256).fill(100 * n + i)])));
  return part(0).concat(part(1), part(2));
}

const alternate = Array.from({ length: 12 }, (_, i) => 'v' + (22 - 2 * i));

test('range concurrency caps all reads on a file, including overlapping readBatch calls', async () => {
  const table = wideTable();
  for (const compression of [undefined, 'lz4', 'zstd']) {
    const bytes = tableToIPC(table, 'file', { compression });
    for (const maxConcurrentReads of [undefined, 1, 3, 8]) {
      const input = tracked(bytes);
      const { readAt } = input;
      let active = 0, peak = 0;
      input.readAt = async (offset, length) => {
        peak = Math.max(peak, ++active);
        const bytes = await readAt(offset, length);
        await new Promise(resolve => setImmediate(resolve));
        active--;
        return bytes;
      };
      const file = await openIPCFileAsync(input, { columns: alternate, maxConcurrentReads });
      assert.equal(peak, maxConcurrentReads === 1 ? 1 : 2);
      const indexes = [2, 0, 1, 0];
      const result = await Promise.all(indexes.map(i => file.readBatch(i)));
      assert.equal(active, 0);
      assert.equal(peak, maxConcurrentReads ?? 4);
      assert.equal(input.reads.length, 3 + indexes.length * (1 + alternate.length));
      for (const [i, batch] of result.entries()) {
        const expected = table.batches[indexes[i]].select(alternate);
        assert.deepEqual(batch.schema, expected.schema);
        assert.deepEqual(batch.toArray(), expected.toArray());
      }
    }
  }
});

test('out-of-order reads refill free slots without waiting for the slowest range', async () => {
  const table = wideTable();
  const bytes = tableToIPC(table, 'file');
  const [block] = blocks(bytes, 3);
  const first = Promise.withResolvers();
  let started = 0;
  const file = await openIPCFileAsync({
    size: bytes.length,
    async readAt(offset, length) {
      if (offset >= block.body && offset < block.body + block.length) {
        if (++started === 1) await first.promise;
      }
      return bytes.slice(offset, offset + length);
    },
  }, { columns: alternate, maxConcurrentReads: 2 });
  const pending = file.readBatch(0);
  await new Promise(resolve => setImmediate(resolve));
  first.resolve();
  assert.equal(started, alternate.length);
  assert.deepEqual((await pending).toArray(), table.batches[0].select(alternate).toArray());
});

test('failed projections stop scheduling, drain outstanding reads and release slots for retries', async () => {
  const table = wideTable();
  const bytes = tableToIPC(table, 'file');
  const [block] = blocks(bytes, 3);
  const failure = new Error('unavailable');
  const slow = Promise.withResolvers();
  let started = 0, settled = false;
  const file = await openIPCFileAsync({
    size: bytes.length,
    async readAt(offset, length) {
      if (offset >= block.body && offset < block.body + block.length) {
        const n = ++started;
        if (n === 1) throw failure;
        if (n === 2) await slow.promise;
      }
      return bytes.slice(offset, offset + length);
    },
  }, { columns: alternate, maxConcurrentReads: 2 });
  const failed = assert.rejects(file.readBatch(0).finally(() => { settled = true; }), error => error === failure);
  const other = file.readBatch(1);
  await new Promise(resolve => setImmediate(resolve));
  slow.resolve();
  assert.equal(settled, false);
  await failed;
  assert.equal(started, 2);
  assert.deepEqual((await other).toArray(), table.batches[1].select(alternate).toArray());
  assert.deepEqual((await file.readBatch(0)).toArray(), table.batches[0].select(alternate).toArray());
});

test('invalid concurrency is rejected before touching the source', async () => {
  for (const maxConcurrentReads of [0, -1, 1.5, NaN, Infinity, 2 ** 53, null, '4']) {
    await assert.rejects(openIPCFileAsync({ size: 100, readAt: assert.fail }, { maxConcurrentReads }), /maxConcurrentReads/);
  }
});

test('readRange receives cancellation and skips queued and future reads', async () => {
  const bytes = tableToIPC(wideTable(), 'file');
  const controller = new AbortController();
  const { signal } = controller;
  const reason = new Error('preview complete');
  let cancel = false, calls = 0;
  const source = {
    size: bytes.length,
    readRange(offset, length, received) {
      assert.equal(received, signal);
      assert.equal(this.size, bytes.length);
      calls++;
      if (cancel) controller.abort(reason);
      return bytes.subarray(offset, offset + length);
    },
  };
  const file = await openIPCFileAsync(source, { signal, maxConcurrentReads: 1 });
  assert.equal((await file.readBatch(0)).numRows, wideTable().batches[0].numRows);
  const before = calls;
  cancel = true;
  const same = error => error === reason;
  await assert.rejects(file.readBatch(1), same);
  await assert.rejects(file.readBatch(0), same);
  await assert.rejects(openIPCFileAsync(source, { signal }), same);
  assert.equal(calls, before + 1);
});

test('caller cancellation takes precedence over a transport rejection', async () => {
  const controller = new AbortController();
  const { signal } = controller;
  const reason = new Error('stop preview');
  const source = {
    size: 1024,
    async readRange() {
      controller.abort(reason);
      throw new Error('socket closed');
    },
  };
  await assert.rejects(openIPCFileAsync(source, { signal, maxConcurrentReads: 1 }),
    error => error === reason);
});

test('cancellation during a sibling read takes precedence after all reads drain', async () => {
  const controller = new AbortController();
  const reason = new Error('stop preview');
  let completed = false;
  const source = {
    size: 1024,
    async readRange(offset, length) {
      if (offset === 0) throw new Error('socket closed');
      await new Promise(resolve => setImmediate(resolve));
      controller.abort(reason);
      completed = true;
      return new Uint8Array(length);
    },
  };
  await assert.rejects(openIPCFileAsync(source, { signal: controller.signal }),
    error => error === reason);
  assert.equal(completed, true);
});

test('async files accept byte views and ArrayBuffers with projection and cancellation', async () => {
  const bytes = tableToIPC(tableFromArrays({ id: Int32Array.of(42), label: ['paid'] }), 'file');
  const padded = new Uint8Array(bytes.length + 4);
  padded.set(bytes, 2);
  for (const input of [padded.subarray(2, -2), padded.buffer.slice(2, -2)]) {
    const controller = new AbortController();
    const { signal } = controller;
    const file = await openIPCFileAsync(input, { signal, columns: ['id'] });
    assert.deepEqual((await file.readBatch(0)).toArray(), [{ id: 42 }]);
    controller.abort();
    await assert.rejects(file.readBatch(0), error => error === signal.reason);
  }
});
