import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ChunkedVector, DictionaryVector, field, fixedSizeList, inspectIPCBatches, largeList, largeListView,
  list, listView, mapType, openIPCFileAsync, runEndEncoded, schema, struct, tableFromArrays, tableFromIPC,
  tableToIPC, union, vectorFromArray, vectorFromBuffers,
} from 'arrow-typescript';

const customer = struct([field('id', 'int32', false)]);
const ids = (...values) => vectorFromArray(values, 'int32');
const records = (values, bitmap) => vectorFromBuffers(customer, {
  length: values.length, children: [ids(...values)], nullBitmap: bitmap === undefined ? undefined : Uint8Array.of(bitmap),
});
const table = column => tableFromArrays({ customer: column });
const required = /required field customer\.id/;

test('record batches validate required children of visible structs even through slices and dictionaries', () => {
  const raw = records([null, 8, null, 9], 11);
  assert.throws(() => table(raw), required);
  const visible = raw.slice(1);
  assert.deepEqual(table(visible).toArray(), [{ customer: { id: 8 } }, { customer: null }, { customer: { id: 9 } }]);
  const chunks = new ChunkedVector(customer, [raw.slice(0, 2), raw.slice(2)]);
  const dict = codes => new DictionaryVector(ids(...codes), chunks);
  assert.doesNotThrow(() => table(dict([3, null, 2, 1])));
  assert.throws(() => table(dict([3, 0])), required);
  assert.throws(() => table(chunks), required);
});

test('lists and list views validate only referenced items of valid rows', () => {
  const child = ids(null, 1, null, 2);
  for (const make of [list, largeList, fixedSizeList, listView, largeListView]) {
    const type = make === fixedSizeList ? make('int32', 1, false) : make('int32', false);
    const offsets = make === largeList || make === largeListView ? BigInt64Array.of(0n, 1n, 2n, 3n, 4n) : Int32Array.of(0, 1, 2, 3, 4);
    const options = { length: 4, children: [child], nullBitmap: Uint8Array.of(10) };
    if (make !== fixedSizeList) options.valueOffsets = offsets;
    if (make === listView || make === largeListView) {
      options.valueSizes = make === largeListView ? BigInt64Array.of(1n, 1n, 1n, 1n) : Int32Array.of(1, 1, 1, 1);
    }
    const valid = vectorFromBuffers(type, options);
    assert.deepEqual(table(valid.slice(1)).getChild('customer').toArray(), [[1], null, [2]]);
    const bad = vectorFromBuffers(type, { ...options, nullBitmap: Uint8Array.of(14) });
    assert.throws(() => table(bad.slice(1)), /required field customer\.item/);
  }
  const views = vectorFromBuffers(listView('int32', false), {
    length: 3, children: [child], valueOffsets: Int32Array.of(3, 1, 1), valueSizes: Int32Array.of(1, 1, 1),
  });
  assert.deepEqual(table(views).getChild('customer').toArray(), [[2], [1], [1]]);
});

test('only the selected union arm must satisfy its required fields', () => {
  for (const kind of ['sparseUnion', 'denseUnion']) {
    const type = union(kind, [field('id', 'int32', false), field('note', 'utf8')], [8, 17]);
    const column = vectorFromBuffers(type, {
      length: 3, typeIds: Uint8Array.of(17, 8, 8), children: [ids(null, 42, null), vectorFromArray([null, null, null], 'utf8')],
      ...(kind === 'denseUnion' && { valueOffsets: Int32Array.of(0, 1, 0) }),
    });
    assert.doesNotThrow(() => table(column.slice(0, 2)));
    assert.throws(() => table(column.slice(1)), required);
  }
});

test('required run-end values use physical runs, including encoded map keys and dictionary references', () => {
  const type = runEndEncoded('int32', 'int32');
  const raw = vectorFromBuffers(type, { length: 1_000_000_000, children: [ids(999_999_999, 1_000_000_000), ids(7, null)] });
  const strict = column => tableFromArrays({ id: column }, schema([field('id', type, false)]));
  assert.doesNotThrow(() => strict(raw.slice(0, -1)));
  assert.throws(() => strict(raw), /required field id/);
  assert.throws(() => strict(new DictionaryVector(ids(999_999_999), raw)), /required field id/);
  const map = mapType(type, 'int32');
  const entries = vectorFromBuffers(map.child.type, { length: 2, children: [raw.slice(-2), ids(1, 2)] });
  const wrap = child => vectorFromBuffers(map, {
    length: 1, valueOffsets: Int32Array.of(0, child.length), children: [child],
  });
  assert.throws(() => wrap(entries), /map key/);
  assert.deepEqual(wrap(entries.slice(0, 1)).get(0), [[7, 1]]);
});

for (const format of ['file', 'stream']) {
  test(format + ' IPC validates projected nested fields while preserving skipped columns', async () => {
    const bytes = tableToIPC(tableFromArrays({ customer: records([null, 8], 2), other: ids(1, 2) }), format);
    // Swap the two validity bits of the child, keeping its declared null count intact.
    const [layout] = inspectIPCBatches(bytes).batches;
    layout.body[layout.buffers[1].offset] = 1;
    assert.throws(() => tableFromIPC(bytes), required);
    assert.throws(() => tableFromIPC(bytes, { columns: ['customer'] }), required);
    assert.deepEqual(tableFromIPC(bytes, { columns: ['other'] }).toArray(), [{ other: 1 }, { other: 2 }]);
    if (format === 'file') {
      const ranged = await openIPCFileAsync({ size: bytes.length, readAt: (offset, length) => bytes.slice(offset, offset + length) }, { columns: ['customer'] });
      await assert.rejects(ranged.readBatch(0), required);
    }
  });
}

test('alternating list views check each visible child once and preserve gaps', () => {
  for (const make of [listView, largeListView]) {
    const n = 1000;
    const child = ids(...Array(n).fill(1), null, ...Array(n).fill(2));
    const valid = child.isValid.bind(child);
    let checks = 0;
    child.isValid = i => { checks++; return valid(i); };
    const offsets = Array.from({ length: n }, (_, i) => i % 2 ? n + 1 : 0);
    const indices = values => make === listView ? Int32Array.from(values) : BigInt64Array.from(values, BigInt);
    const views = () => vectorFromBuffers(make('int32', false), {
      length: n, children: [child], valueOffsets: indices(offsets), valueSizes: indices(Array(n).fill(n)),
    });
    table(views());
    assert.equal(checks, n * 2);
    offsets[n - 1] = 1;
    assert.throws(() => table(views()), /required field customer.item/);
  }
});

test('nested list views propagate visible rows before validating inner ranges', () => {
  const inner = vectorFromBuffers(listView('int32', false), {
    length: 3, children: [ids(1, null, 2)], valueOffsets: Int32Array.of(0, 1, 2), valueSizes: Int32Array.of(1, 1, 1),
  });
  const outer = index => vectorFromBuffers(listView(inner.type), {
    length: 2, children: [inner], valueOffsets: Int32Array.of(2, index), valueSizes: Int32Array.of(1, 1),
  });
  assert.doesNotThrow(() => table(outer(0)));
  assert.throws(() => table(outer(1)), /required field customer.item.item/);
});
