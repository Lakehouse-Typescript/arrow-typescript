import assert from 'node:assert/strict';
import test from 'node:test';
import { openIPCFile, dictionaryFromArray, Table, tableFromArrays, tableFromIPC, tableToIPC } from 'arrow-typescript';

test('indexed files resolve deltas before out-of-order reads and honor byte offsets', () => {
  const data = city => tableFromArrays({ city: dictionaryFromArray(city) });
  const input = data(['a', 'b']).concat(data(['c', 'a']), data([null, 'd']));
  for (const compression of [undefined, 'zstd', 'lz4']) {
    const file = tableToIPC(new Table(input.schema, input.batches, { tag: 'cities' }), 'file', { compression });
    const bytes = new Uint8Array(file.length + 3);
    bytes.set(file, 3);
    const reader = openIPCFile(bytes.subarray(3));
    assert.equal(reader.numRecordBatches, 3);
    assert.deepEqual(reader.schema, input.schema);
    assert.deepEqual(reader.fileMetadata, { tag: 'cities' });
    for (const i of [2, 0, 1, 2]) assert.deepEqual(reader.readBatch(i).toArray(), input.batches[i].toArray());
    for (const i of [-1, 3, NaN, 0.5]) assert.throws(() => reader.readBatch(i), /index/);
  }
  assert.throws(() => openIPCFile(tableToIPC(input)), /magic/);
});

test('a selective read skips unrelated record headers and bodies', () => {
  const data = tableFromArrays({ x: new Int32Array(10000) }).concat(tableFromArrays({ x: Int32Array.of(42) }));
  const bytes = tableToIPC(data, 'file');
  const reader = openIPCFile(bytes.buffer, { maxBodyBytes: 8 });
  assert.equal(reader.readBatch(1).getChild('x').get(0), 42);
  assert.throws(() => reader.readBatch(0), /body limit/);
  assert.throws(() => tableFromIPC(bytes, { maxBodyBytes: 8 }), /body limit/);
  const view = new DataView(bytes.buffer);
  const first = 16 + view.getInt32(12, true);
  view.setInt32(first + 4, 0, true);
  const partial = openIPCFile(bytes);
  assert.equal(partial.readBatch(1).getChild('x').get(0), 42);
  assert.throws(() => partial.readBatch(0), /block metadata/);
  assert.throws(() => tableFromIPC(bytes), /block metadata/);
});
