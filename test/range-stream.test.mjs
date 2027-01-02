import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  dictionaryFromArray, openIPCFileAsync, openIPCRangeStream, Table, tableFromArrays, tableFromIPC,
  tableFromRows, tableToIPC,
} from 'arrow-typescript';
import { decodeMessage, Meta, view } from '../dist/ipc-metadata.js';

// Emulate an object stored in small pieces. Each call returns an independent,
// deliberately unaligned view containing exactly the requested bytes.
function fragmented(bytes, width = 37) {
  const chunks = [];
  for (let i = 0; i < bytes.length; i += width) {
    chunks.push(bytes.subarray(i, i + width));
  }
  const reads = [];
  return {
    size: bytes.length, reads,
    async readRange(offset, length, signal) {
      signal?.throwIfAborted();
      assert.ok(offset >= 0 && length > 0 && length <= bytes.length - offset);
      reads.push([offset, length]);
      const result = Buffer.alloc(length + 1).subarray(1);
      let pos = 0;
      while (pos < length) {
        const start = offset + pos;
        const part = chunks[Math.floor(start / width)].subarray(start % width, start % width + length - pos);
        result.set(part, pos);
        pos += part.length;
      }
      return result;
    },
  };
}

// Locate messages in a modern test fixture independently of the range reader.
function index(bytes) {
  const frames = [];
  for (let offset = 0; offset < bytes.length;) {
    const length = view(bytes).getInt32(offset + 4, true);
    if (!length) {
      break;
    }
    const start = offset + 8 + length;
    const header = bytes.subarray(offset + 8, start);
    const message = decodeMessage(header);
    frames.push({ offset, header, message, start, end: start + message.length });
    offset = start + message.length;
  }
  return frames;
}

async function collect(input, options) {
  const stream = await openIPCRangeStream(input, options);
  return Array.fromAsync(stream.batches);
}

test('counts retain the complete source schema and skip every body, including compressed dictionaries', async () => {
  const part = value => tableFromArrays({
    city: dictionaryFromArray([value, null]), payload: ['x'.repeat(100_000), 'y'], id: BigInt64Array.of(-1n, 42n),
  });
  const table = part('Berlin').concat(part('Oslo'));
  for (const compression of [undefined, 'lz4', 'zstd']) {
    const bytes = tableToIPC(table, 'stream', { compression });
    const frames = index(bytes);
    const source = fragmented(bytes);
    const stream = await openIPCRangeStream(source, { columns: [], maxProjectedBytes: 0, maxDecodedBytes: 0 });
    assert.deepEqual(stream.sourceSchema, table.schema);
    assert.deepEqual(stream.schema.fields, []);
    assert.equal(source.reads.length, 2);
    const batches = await Array.fromAsync(stream.batches);
    assert.deepEqual(batches.map(b => [b.numCols, b.numRows]), [[0, 2], [0, 2]]);
    assert.deepEqual(source.reads, [
      ...frames.flatMap(f => [[f.offset, 8], [f.offset + 8, f.header.length]]), [bytes.length - 8, 8],
    ]);
  }
});

test('projected ranges skip a large middle column and stop before subsequent messages', async () => {
  const part = n => tableFromArrays({
    id: Int32Array.of(n), payload: ['x'.repeat(1_000_000)], name: ['Athens'],
  });
  const bytes = tableToIPC(part(42).concat(part(43)));
  const [, record, next] = index(bytes);
  const source = fragmented(bytes, 4093);
  const columns = ['name', 'id'];
  const pending = openIPCRangeStream(source, { columns, maxProjectedBytes: 18 });
  columns.length = 0;
  const stream = await pending;
  assert.deepEqual(stream.schema.fields.map(f => f.name), ['name', 'id']);
  const first = await stream.batches.next();
  assert.deepEqual(first.value.toArray(), [{ name: 'Athens', id: 42 }]);
  assert.deepEqual(source.reads.slice(4), [[record.start, 4], [record.end - 16, 14]]);
  assert.ok(source.reads.every(([offset, size]) => offset + size <= next.offset));
  await Promise.all([stream.close(), stream.close()]);
  assert.equal((await stream.batches.next()).done, true);
  assert.equal(source.reads.length, 6);
});

test('byte views, legacy framing, unions and one-byte fragments match full stream reads', async () => {
  for (const fixture of ['dictionary', 'legacy', 'union-v4']) {
    const bytes = readFileSync(new URL('./fixtures/' + fixture + '.stream', import.meta.url));
    const table = tableFromIPC(bytes);
    const copy = new Uint8Array(bytes.length + 4);
    copy.set(bytes, 2);
    for (const input of [copy.buffer.slice(2, -2), copy.subarray(2, -2), fragmented(bytes, 1)]) {
      for (const columns of [undefined, [], [table.schema.fields.at(-1).name]]) {
        const result = await collect(input, { columns });
        const expected = columns ? table.select(columns) : table;
        assert.deepEqual(result.flatMap(batch => batch.toArray()), expected.toArray());
      }
    }
  }
});

test('schema-only streams, empty batches and zero-field rows retain their shape', async () => {
  const empty = tableFromArrays({ id: new Int32Array(0) });
  for (const input of [new Table(empty.schema, []), empty, tableFromRows([{}, {}])]) {
    const stream = await openIPCRangeStream(tableToIPC(input), { requireEndMarker: true });
    assert.deepEqual(stream.schema, input.schema);
    const batches = await Array.fromAsync(stream.batches);
    assert.deepEqual(batches.map(b => b.numRows), input.batches.map(b => b.numRows));
  }
});

test('a finite object validates end markers, exact EOF and unrequested body extents', async () => {
  const bytes = tableToIPC(tableFromArrays({ id: Int32Array.of(42) }));
  const [schema, record] = index(bytes);
  const clean = bytes.subarray(0, -8);
  const options = { columns: [] };
  assert.equal((await collect(clean, options))[0].numRows, 1);
  await assert.rejects(collect(clean, { ...options, requireEndMarker: true }), /end marker/);
  const legacyEnd = Buffer.concat([clean, new Uint8Array(4)]);
  assert.equal((await collect(legacyEnd, { ...options, requireEndMarker: true })).length, 1);
  for (const extra of [Buffer.concat([bytes, bytes]), Buffer.concat([legacyEnd, Uint8Array.of(1)])]) {
    await assert.rejects(collect(extra, options), /trailing bytes/);
  }
  for (const end of [1, 3, 5, 8, schema.end - 1, record.start - 1, record.end - 1, bytes.length - 1]) {
    await assert.rejects(collect(fragmented(bytes.subarray(0, end)), options), /truncated stream/);
  }
  await assert.rejects(collect(bytes.subarray(schema.end), options), /expected schema/);
  await assert.rejects(collect(Buffer.concat([bytes.subarray(0, schema.end), bytes]), options), /unexpected schema/);
  await assert.rejects(collect(new Uint8Array(), options), /missing schema/);
  const negative = bytes.slice();
  view(negative).setInt32(4, -2, true);
  await assert.rejects(collect(negative, options), /metadata length/);
});

test('invalid ranges and options fail before data requests', async () => {
  for (const size of [-1, 0.25, NaN, 2 ** 53]) {
    await assert.rejects(openIPCRangeStream({ size, readAt: assert.fail }), /stream size/);
  }
  const unused = { size: 1024, readAt: assert.fail };
  for (const maxProjectedBytes of [-1, 0.5, 2 ** 53, '10', NaN, null]) {
    const options = { maxProjectedBytes };
    await assert.rejects(openIPCRangeStream(unused, options), /maxProjectedBytes/);
    await assert.rejects(openIPCFileAsync(unused, options), /maxProjectedBytes/);
  }
  await assert.rejects(openIPCRangeStream(unused, { requireEndMarker: 1 }), /boolean/);
  await assert.rejects(openIPCRangeStream(unused, { maxConcurrentReads: 0 }), /maxConcurrentReads/);
  await assert.rejects(openIPCRangeStream({ size: 64, readAt: () => '' }), /Uint8Array/);
  await assert.rejects(openIPCRangeStream({ size: 64, readRange: () => new Uint8Array(7) }), /readRange length/);
  const bytes = tableToIPC(tableFromArrays({ id: [42] }));
  await assert.rejects(openIPCRangeStream(bytes, { columns: ['id', 'id'] }), /Duplicate/);
  await assert.rejects(openIPCRangeStream(bytes, { columns: ['name'] }), /Unknown column/);
  await assert.rejects(openIPCRangeStream(bytes, { maxMetadataBytes: 1 }), /metadata limit/);
});

test('a batch cap covers all selected encoded ranges and coalesced padding before reads', async () => {
  const table = tableFromArrays({
    a: Int32Array.of(1), b: Int32Array.of(2), unused: ['x'.repeat(16_384)], c: Int32Array.of(3),
  });
  for (const format of ['stream', 'file']) {
    const bytes = tableToIPC(table, format);
    const source = fragmented(bytes);
    async function load(options) {
      source.reads.length = 0;
      if (format === 'stream') {
        return (await collect(source, options))[0];
      }
      const file = await openIPCFileAsync(source, options);
      return file.readBatch(0);
    }
    const columns = ['c', 'b', 'a'];
    await assert.rejects(load({ columns, maxProjectedBytes: 15 }), {
      name: 'IPCReadLimitError', resource: 'maxProjectedBytes', actual: 16, limit: 15, unit: 'bytes',
    });
    assert.equal(source.reads.length, 4);
    const batch = await load({ columns, maxProjectedBytes: 16 });
    assert.deepEqual(batch.toArray(), [{ c: 3, b: 2, a: 1 }]);
    assert.deepEqual(source.reads.slice(4, 6).map(r => r[1]), [12, 4]);
    await assert.rejects(load({ maxProjectedBytes: 16 }), /projected buffer limit/);
    await assert.rejects(load({ columns: [], maxBodyBytes: 16 }), /body limit/);
    await assert.rejects(load({ columns, maxDecodedBytes: 11 }), {
      name: 'IPCReadLimitError', resource: 'maxDecodedBytes', actual: 12, limit: 11, unit: 'bytes',
    });
    assert.equal(source.reads.length, 4);
  }
});

test('the projected cap applies to selected dictionaries before opening their bodies', async () => {
  const table = tableFromArrays({ id: Int32Array.of(1), label: dictionaryFromArray(['x'.repeat(100_000)]) });
  for (const compression of [undefined, 'lz4', 'zstd']) {
    const bytes = tableToIPC(table, 'stream', { compression });
    const [, dictionary] = index(bytes);
    const source = fragmented(bytes, 13);
    await assert.rejects(collect(source, { columns: ['label'], maxProjectedBytes: 4 }), /projected buffer limit/);
    assert.equal(source.reads.length, 4);
    const batches = await collect(source, { columns: ['id'], maxProjectedBytes: 64 });
    assert.deepEqual(batches[0].toArray(), [{ id: 1 }]);
    for (const [offset, length] of source.reads) {
      assert.ok(offset + length <= dictionary.start || offset >= dictionary.end);
    }
  }
});

test('compressed buffer budgets distinguish stored bytes from decoded values', async () => {
  const data = tableFromArrays({ x: new Int32Array(4096).fill(42) });
  for (const compression of ['lz4', 'zstd']) {
    const bytes = tableToIPC(data, 'stream', { compression });
    const source = fragmented(bytes);
    const options = { columns: ['x'], maxProjectedBytes: 1024, maxDecodedBytes: 16384 };
    assert.equal((await collect(source, options))[0].getChild('x').get(4095), 42);
    for (const [change, expected] of [[{ maxProjectedBytes: 8 }, /projected/], [{ maxDecodedBytes: 16383 }, /decoded/]]) {
      source.reads.length = 0;
      await assert.rejects(collect(source, { ...options, ...change }), expected);
      assert.equal(source.reads.length, 4);
    }
  }
});

test('skipped descriptors still require valid bounds and a preceding dictionary', async () => {
  const text = s => tableFromArrays({ label: dictionaryFromArray([s]) });
  const bytes = tableToIPC(text('first').concat(text('second')));
  const [schema, , first, delta] = index(bytes);
  for (const start of [first.offset, delta.offset]) {
    const noBase = Buffer.concat([bytes.subarray(0, schema.end), bytes.subarray(start)]);
    await assert.rejects(collect(noBase, { columns: [] }), /missing dictionary|delta without base/);
  }
  const { header } = first.message;
  const buffers = header.vector(2, 16);
  header.data.setBigInt64(buffers.start + (buffers.length - 1) * 16, BigInt(first.message.length + 1), true);
  await assert.rejects(collect(bytes, { columns: [] }), /buffer bounds/);
});

test('a skipped body larger than 4 GiB retains exact absolute positions', async () => {
  const bytes = tableToIPC(tableFromArrays({ id: Int32Array.of(42) }));
  const [, record] = index(bytes);
  const gap = 2 ** 32 + 8;
  const header = new Meta(view(record.header));
  header.data.setBigInt64(header.slot(3, 8), BigInt(record.message.length + gap), true);
  let endSeen = false;
  const source = {
    size: bytes.length + gap,
    readAt(offset, length) {
      if (offset >= record.start) {
        assert.equal(offset, record.end + gap);
        endSeen = true;
        offset -= gap;
      }
      return bytes.subarray(offset, offset + length);
    },
  };
  const batches = await collect(source, { columns: [], maxBodyBytes: source.size, maxProjectedBytes: 0 });
  assert.equal(batches[0].numRows, 1);
  assert.equal(endSeen, true);
});

test('abort and close reach active requests, stop queued work and preserve cancellation reasons', async () => {
  await assert.rejects(openIPCRangeStream({ size: 128, readAt: assert.fail }, { signal: AbortSignal.abort() }),
    { name: 'AbortError' });
  const table = tableFromArrays(Object.fromEntries(Array.from({ length: 12 }, (_, i) =>
    ['v' + i, new Int32Array(100).fill(i)])));
  const bytes = tableToIPC(table);
  const [, record] = index(bytes);
  const columns = ['v0', 'v2', 'v4', 'v6', 'v8', 'v10'];
  for (const cancel of ['open', 'close', 'abort']) {
    const started = Promise.withResolvers();
    const controller = new AbortController();
    let count = 0;
    const source = {
      size: bytes.length,
      readAt(offset, length, signal) {
        if (cancel !== 'open' && offset < record.start) {
          return bytes.subarray(offset, offset + length);
        }
        count++;
        started.resolve();
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('transport stopped')), { once: true });
        });
      },
    };
    const pending = openIPCRangeStream(source, { columns, maxConcurrentReads: 2, signal: controller.signal });
    const stream = cancel === 'open' ? undefined : await pending;
    const read = stream ? stream.batches.next() : pending;
    await started.promise;
    const reason = new Error('finished');
    const failed = assert.rejects(read, cancel === 'close' ? { name: 'AbortError' } : error => error === reason);
    if (cancel === 'close') {
      await stream.close();
    } else {
      controller.abort(reason);
    }
    await failed;
    assert.equal(count, cancel === 'open' ? 1 : 2);
  }
});

test('disposing a range stream releases the paused reader without pulling a batch', async () => {
  const input = fragmented(tableToIPC(tableFromArrays({ id: [1, 2] })));
  const stream = await openIPCRangeStream(input);
  const reads = input.reads.length;
  await stream[Symbol.asyncDispose]();
  await stream.close();
  assert.equal((await stream.batches.next()).done, true);
  assert.equal(input.reads.length, reads);
});
