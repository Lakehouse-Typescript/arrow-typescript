import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createIPCMessageWriter, field, inspectIPCBatches, largeList, list, mapType, recordBatchFromArrays,
  tableFromIPC, tableToIPC, union, vectorFromArray, vectorFromBuffers, vectorFromUtf8, writeIPCStream,
} from 'arrow-typescript';

test('one logical Int32 shares storage but writes only four data bytes', async () => {
  const data = new Int32Array(1_000_000).fill(42);
  const column = vectorFromBuffers('int32', { length: 1, data });
  const batch = recordBatchFromArrays({ column });
  assert.equal(column.buffers[1].buffer, data.buffer);
  assert.equal(column.compact().buffers[1].buffer, data.buffer);
  assert.equal(column.compact().buffers[1].length, 4);
  const writer = createIPCMessageWriter(batch.schema);
  const [message] = writer.write(batch);
  assert.equal(message.body.length, 8); // Int32 and four bytes of zero padding
  assert.deepEqual([...message.body], [42, 0, 0, 0, 0, 0, 0, 0]);
  const chunks = await Array.fromAsync(writeIPCStream(batch.schema, [batch]));
  assert.ok(chunks.some(chunk => chunk.buffer === data.buffer && chunk.length === 4));
  const stream = tableToIPC(batch);
  assert.deepEqual(Buffer.concat(chunks), Buffer.from(stream));
  assert.equal(tableFromIPC(stream, { maxDecodedBytes: 4 }).get(0).column, 42);
});

test('IPC trims fixed-width values and masks spare bits without touching caller memory', () => {
  const validity = Uint8Array.of(0xfd, 0xff);
  const data = Uint8Array.of(0xff, 0xff);
  const raw = {
    flags: vectorFromBuffers('bool', { length: 3, data, nullBitmap: validity }),
    words: vectorFromBuffers('uint16', { length: 3, data: Uint16Array.of(1, 2, 3, 4), nullBitmap: data }),
    bytes: vectorFromBuffers({ kind: 'fixedSizeBinary', byteWidth: 2 }, {
      length: 3, data: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8),
    }),
  };
  const batch = recordBatchFromArrays(raw);
  const stream = tableToIPC(batch);
  const [layout] = inspectIPCBatches(stream).batches;
  assert.deepEqual(layout.buffers.map(b => b.length), [1, 1, 0, 6, 0, 6]);
  assert.equal(layout.body[layout.buffers[0].offset], 5);
  assert.equal(layout.body[layout.buffers[1].offset], 7);
  assert.deepEqual(tableFromIPC(stream).toArray(), batch.toArray());
  assert.deepEqual(validity, Uint8Array.of(0xfd, 0xff));
  assert.deepEqual(data, Uint8Array.of(0xff, 0xff));
});

test('packed strings, binary, lists and maps exclude unused prefixes and suffixes', () => {
  const data = new TextEncoder().encode('beforeOKafter');
  const valueOffsets = Int32Array.of(6, 8, 13);
  const input = { length: 1, valueOffsets, data };
  const large = { ...input, valueOffsets: BigInt64Array.of(6n, 8n, 13n) };
  const labels = vectorFromArray(['before', 'OK', 'after']);
  const type = mapType('utf8', 'int32');
  const entries = vectorFromArray(labels.toArray().map((key, value) => ({ key, value })), type.child.type);
  const columns = {
    packed: vectorFromUtf8(input),
    text: vectorFromBuffers('utf8', input),
    binary: vectorFromBuffers('binary', input),
    wide: vectorFromBuffers('largeUtf8', large),
    bytes: vectorFromBuffers('largeBinary', large),
    list: vectorFromBuffers(list('utf8'), { length: 1, valueOffsets: Int32Array.of(1, 2, 3), children: [labels] }),
    large: vectorFromBuffers(largeList('utf8'), { length: 1, valueOffsets: BigInt64Array.of(1n, 2n), children: [labels] }),
    map: vectorFromBuffers(type, { length: 1, valueOffsets: Int32Array.of(1, 2), children: [entries] }),
  };
  const batch = recordBatchFromArrays(columns);
  for (const column of Object.values(columns)) {
    const compact = column.compact();
    assert.deepEqual(compact.toArray(), column.toArray());
    assert.equal(compact.valueOffset(0), 0);
    const wide = ['largeUtf8', 'largeBinary', 'largeList'].includes(column.type.kind ?? column.type);
    assert.equal(compact.buffers[1].length, wide ? 16 : 8);
    if (compact.children.length) assert.equal(compact.children[0].length, 1);
    else assert.equal(compact.buffers[2].buffer, data.buffer);
  }
  for (const format of ['stream', 'file']) for (const compression of [undefined, 'lz4', 'zstd']) {
    const bytes = tableToIPC(batch, format, { compression });
    assert.deepEqual(tableFromIPC(bytes).toArray(), batch.toArray());
    for (const marker of ['before', 'after']) assert.equal(Buffer.from(bytes).includes(marker), false);
  }
  assert.deepEqual(valueOffsets, Int32Array.of(6, 8, 13));
  assert.equal(columns.packed.valueOffset(0), 6);
});

test('empty views and zero-based prefixes keep only their logical offsets and payload', () => {
  const data = new TextEncoder().encode('abcdef');
  const valueOffsets = Int32Array.of(0, 1, 6);
  const prefix = vectorFromBuffers('utf8', { length: 1, data, valueOffsets });
  const empty = vectorFromBuffers('utf8', { length: 0, data, valueOffsets: Int32Array.of(5, 6) });
  assert.equal(prefix.compact().buffers[1].buffer, valueOffsets.buffer);
  assert.deepEqual(prefix.compact().buffers.map(b => b.length), [0, 8, 1]);
  assert.equal(empty.compact().valueOffset(0), 0);
  assert.deepEqual(empty.compact().buffers.map(b => b.length), [0, 4, 0]);
});

test('dense union compaction excludes unreferenced child slots and handles gaps', () => {
  const type = union('denseUnion', [field('s', 'utf8'), field('n', 'int32')], [11, 3]);
  const choice = vectorFromBuffers(type, {
    length: 4, typeIds: Uint8Array.of(11, 3, 11, 11, 11), valueOffsets: Int32Array.of(1, 0, 3, 4, 5),
    children: [vectorFromArray(['before', 'x', 'gap', 'y', 'z', 'after']), vectorFromArray([2, 7], 'int32')],
  });
  const compact = choice.compact();
  assert.deepEqual(compact.children.map(c => c.toArray()), [['x', 'y', 'z'], [2]]);
  assert.deepEqual(compact.buffers.map(b => b.length), [4, 16]);
  assert.deepEqual(compact.toArray(), ['x', 2, 'y', 'z']);
  assert.deepEqual(compact.unionEntry(3), { child: 0, row: 2 });
  const bytes = tableToIPC(recordBatchFromArrays({ choice }));
  for (const marker of ['before', 'gap', 'after']) assert.equal(Buffer.from(bytes).includes(marker), false);
  assert.deepEqual(tableFromIPC(bytes).getChild('choice').toArray(), choice.toArray());
});
