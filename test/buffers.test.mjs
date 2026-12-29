import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DictionaryVector, field, inspectIPCBatches, list, mapType, recordBatchFromArrays, struct,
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

test('builders can reuse a child array while vectors retain their validated children and borrowed bytes', () => {
  const data = Int32Array.of(27, 28);
  const ids = vectorFromArray(data);
  const children = [ids];
  const objects = vectorFromBuffers(struct([field('id', 'int32')]), { length: 2, children });
  const tags = vectorFromBuffers(union('sparseUnion', [field('id', 'int32')]), {
    length: 2, typeIds: Uint8Array.of(0, 0), children,
  });
  const batch = recordBatchFromArrays({ objects, tags });
  children[0] = vectorFromArray(Float32Array.of(3, 4));
  const expected = [{ objects: { id: 27 }, tags: 27 }, { objects: { id: 28 }, tags: 28 }];
  assert.deepEqual(batch.toArray(), expected);
  children.length = 0;
  for (const column of [objects, tags]) {
    assert.equal(column.children[0], ids);
    assert.equal(column.children[0].buffers[1].buffer, data.buffer);
  }
  for (const format of ['file', 'stream']) {
    assert.deepEqual(tableFromIPC(tableToIPC(batch, format)).toArray(), expected);
    assert.deepEqual(tableFromIPC(tableToIPC(batch.slice(1), format)).toArray(), expected.slice(1));
  }
});

test('nullable slices count only the source range, including unaligned nested slices', () => {
  const rows = Array.from({ length: 41 }, (_, i) => i % 5 < 2 ? null : i);
  const source = vectorFromArray(rows, 'int32');
  for (let offset = 0; offset < 8; offset++) {
    const parent = source.slice(offset, -2);
    const expected = rows.slice(offset, -2);
    for (let start = 0; start <= parent.length; start++) {
      for (let end = start; end <= parent.length; end++) {
        const slice = parent.slice(start, end);
        const values = expected.slice(start, end);
        assert.equal(slice.nullCount, values.filter(x => x === null).length);
        assert.equal(slice.buffers[0], source.buffers[0]);
        assert.deepEqual(slice.toArray(), values);
      }
    }
  }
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

test('maps respect sliced entry structs, child offsets and duplicate keys', () => {
  const type = mapType('utf8', 'int32');
  const keys = vectorFromArray(['prefix', null, 'a', 'a', 'b', null]).slice(1);
  const values = vectorFromArray([0, -1, 1, null, 2, -2], 'int32').slice(1);
  const entries = vectorFromBuffers(type.child.type, { length: 5, children: [keys, values] });
  const map = vectorFromBuffers(type, {
    length: 2, valueOffsets: Int32Array.of(0, 2, 3), children: [entries.slice(1, 4)],
  });
  const expected = [[['a', 1], ['a', null]], [['b', 2]]];
  assert.deepEqual(map.toArray(), expected);
  assert.deepEqual(map.slice(1).get(0), expected[1]);
  assert.deepEqual(map.slice(1).compact().get(0), expected[1]);
  for (const format of ['file', 'stream']) {
    const bytes = tableToIPC(recordBatchFromArrays({ map }), format);
    assert.deepEqual(tableFromIPC(bytes).getChild('map').toArray(), expected);
  }
});

test('map buffers reject null entries and keys within the supplied child', () => {
  const type = mapType('utf8', 'int32');
  const wrap = child => vectorFromBuffers(type, {
    length: 1, valueOffsets: Int32Array.of(0, 1), children: [child],
  });
  const entries = vectorFromArray([{ key: 'a', value: 1 }, null], type.child.type);
  assert.throws(() => wrap(entries.slice(1)), /map entry/);
  const keys = vectorFromArray(['a', null]);
  const values = vectorFromArray([null, 2], 'int32');
  const bad = vectorFromBuffers(type.child.type, { length: 2, children: [keys, values] });
  assert.throws(() => wrap(bad.slice(1)), /map key/);
  assert.deepEqual(wrap(bad.slice(0, 1)).get(0), [['a', null]]);
});
