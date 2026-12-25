import assert from 'node:assert/strict';
import test from 'node:test';
import {
  readIPCStream, RecordBatch, Table, tableFromArrays, tableFromIPC, tableToIPC, writeIPCStream,
} from 'arrow-typescript';
import { decodeLZ4, encodeLZ4 } from '../dist/lz4.js';

const source = tableFromArrays({
  seq: Int32Array.from({ length: 45000 }, (_, i) => i % 29),
  fixed: new BigUint64Array(45000).fill(789n),
  nullable: Array.from({ length: 45000 }, (_, i) => i % 4 === 0 ? null : i % 5 === 0),
});
const batch = new RecordBatch(source.schema, source.batches[0].columns, source.numRows, { partition: 'A' });
const table = new Table(batch.schema, [batch, batch.slice(42, 55)], { version: 'v1' });

for (const compression of ['lz4', 'zstd']) {
  for (const format of ['file', 'stream']) {
    test(compression + ' ' + format + ' retains values and custom metadata across batches', async () => {
      const bytes = tableToIPC(table, format, { compression });
      assert.ok(bytes.length < tableToIPC(table, format).length / 4);
      const result = tableFromIPC(bytes);
      assert.deepEqual(result.schema, table.schema);
      assert.deepEqual(result.fileMetadata, format === 'file' ? { version: 'v1' } : {});
      assert.deepEqual(result.batches.map(b => b.metadata), [{ partition: 'A' }, { partition: 'A' }]);
      for (const f of table.schema.fields) {
        assert.deepEqual(result.getChild(f.name).toArray(), table.getChild(f.name).toArray());
      }
      if (format === 'stream') {
        const stream = writeIPCStream(source.schema, table.batches, { compression });
        const chunks = await Array.fromAsync(stream);
        assert.deepEqual(new Uint8Array(Buffer.concat(chunks)), bytes);
        const restored = await Array.fromAsync(readIPCStream(chunks));
        assert.equal(restored.length, 2);
        assert.deepEqual(restored[1].toArray(), batch.slice(42, 55).toArray());
      }
    });
  }
  test(compression + ' enforces byte limits before expanding batch buffers', async () => {
    const bytes = tableToIPC(table, 'stream', { compression });
    for (const key of ['maxMetadataBytes', 'maxBodyBytes', 'maxDecodedBytes']) {
      const limits = { [key]: 64 };
      assert.throws(() => tableFromIPC(bytes, limits), /limit/);
      assert.throws(() => tableFromIPC(tableToIPC(table, 'file', { compression }), limits), /limit/);
      await assert.rejects(Array.fromAsync(readIPCStream([bytes], limits)), /limit/);
    }
    assert.throws(() => tableFromIPC(bytes, { maxBodyBytes: -1 }), /limit/);
  });
}

test('LZ4 raw, repeated, overlapping and mixed blocks round trip around block boundaries', () => {
  let seed = 123456;
  function next() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed >>> 24;
  }
  for (const length of [0, 1, 12, 13, 16, 255, 269, 4095, 65535, 65536, 65537, 190000]) {
    for (const fill of [next, () => 0, (_, i) => i < 65536 ? next() : i % 3]) {
      const bytes = Uint8Array.from({ length }, fill);
      assert.deepEqual(decodeLZ4(encodeLZ4(bytes), length), bytes);
    }
  }
});

test('LZ4 rejects inconsistent lengths, bad descriptors and truncated blocks', () => {
  const frame = encodeLZ4(new Uint8Array(1200).fill(77));
  for (let i = 0; i < frame.length; i++) assert.throws(() => decodeLZ4(frame.subarray(0, i), 1200), RangeError);
  assert.throws(() => decodeLZ4(frame, 1199), /bounds/);
  assert.throws(() => decodeLZ4(frame, 1201), /length/);
  frame[6] ^= 1;
  assert.throws(() => decodeLZ4(frame, 1200), /checksum/);
  assert.throws(() => tableToIPC(table, 'stream', { compression: 'x' }), /compression/);
});
