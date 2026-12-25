import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DictionaryVector, field, inspectIPCBatches, list, recordBatchFromArrays,
  tableFromIPC, tableToIPC, union, vectorFromArray, vectorFromBuffers,
} from '../dist/index.js';

test('raw vectors share buffers and validate physical layouts', () => {
  const data = Int32Array.of(4, 8, 12);
  const numbers = vectorFromBuffers('int32', { length: 3, data, nullBitmap: Uint8Array.of(5) });
  assert.equal(numbers.buffers[1].buffer, data.buffer);
  assert.deepEqual(numbers.toArray(), [4, null, 12]);
  const offsets = Int32Array.of(0, 2, 3);
  const nested = vectorFromBuffers(list('int32'), { length: 2, children: [numbers], valueOffsets: offsets });
  assert.deepEqual(nested.toArray(), [[4, null], [12]]);
  const bytes = new TextEncoder().encode('éa');
  assert.deepEqual(vectorFromBuffers('utf8', { length: 2, valueOffsets: offsets, data: bytes }).toArray(), ['é', 'a']);
  assert.throws(() => vectorFromBuffers('int32', { length: 4, data }), /short/);
  assert.throws(() => vectorFromBuffers('int32', { length: 3, data, nullCount: 1 }), /null count/);
  assert.throws(() => vectorFromBuffers(list('utf8'), { length: 2, children: [numbers], valueOffsets: offsets }), /child type/);
  assert.throws(() => vectorFromBuffers('utf8', { length: 2, data: bytes, valueOffsets: Int32Array.of(0, 3, 2) }), /offsets/);
  const type = union('denseUnion', [field('x', 'int32')], [7]);
  assert.throws(() => vectorFromBuffers(type, {
    length: 1, typeIds: Uint8Array.of(7), valueOffsets: Int32Array.of(3), children: [numbers],
  }), /union offset/);
});

for (const format of ['file', 'stream']) {
  test(format + ' reports raw buffers and compression for custom codecs', () => {
    const batch = recordBatchFromArrays({ id: vectorFromArray([1, 2, null], 'uint32') });
    for (const compression of [undefined, 'lz4', 'zstd']) {
      const bytes = tableToIPC(batch, format, { compression });
      const { schema, batches } = inspectIPCBatches(bytes);
      assert.deepEqual(schema, batch.schema);
      const [layout, extra] = batches;
      assert.equal(extra, undefined);
      assert.equal(layout.length, 3);
      assert.equal(layout.compression, compression);
      assert.deepEqual(layout.nodes, [{ length: 3, nullCount: 1 }]);
      assert.equal(layout.buffers.length, 2);
      assert.equal(layout.body.buffer, bytes.buffer);
      for (const { offset, length } of layout.buffers) assert.ok(offset + length <= layout.body.length);
    }
  });

  test(format + ' preserves wide dictionary codes and omits unused values from slices', () => {
    for (const type of ['int32', 'uint32', 'int64', 'uint64']) {
      const codes = type.endsWith('64') ? [1n, 0n, null, 0n] : [1, 0, null, 0];
      const vector = new DictionaryVector(vectorFromArray(codes, type), vectorFromArray(['show', 'hidden'], 'utf8'));
      const batch = recordBatchFromArrays({ city: vector });
      const bytes = tableToIPC(batch, format);
      const column = tableFromIPC(bytes).getChild('city');
      assert.equal(column.indices.type, type);
      assert.deepEqual(column.toArray(), ['hidden', 'show', null, 'show']);
      assert.throws(() => inspectIPCBatches(bytes), /dictionary-free/);
      const selected = tableToIPC(batch.slice(1), format);
      assert.equal(Buffer.from(selected).includes('hidden'), false);
      assert.deepEqual(tableFromIPC(selected).getChild('city').toArray(), ['show', null, 'show']);
    }
  });
}
