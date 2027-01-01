import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decimal, field, fixedSizeList, list, mapType, RecordBatch, recordBatchFromArrays, schema, struct, Table, tableFromArrays,
  tableFromRows, timestamp, vectorFromArray,
} from 'arrow-typescript';

test('row shape follows the schema through projection, slicing and iteration', () => {
  const values = tableFromRows([{ id: 1n }, { title: 'news' }]);
  assert.deepEqual(values.toArray(), [{ id: 1n, title: null }, { id: null, title: 'news' }]);
  const projection = values.select(['title']).slice(1);
  assert.deepEqual(projection.get(0), { title: 'news' });
  assert.deepEqual([...projection], [{ title: 'news' }]);
  assert.deepEqual(projection.batches[0].select([]).toArray(), [{}]);
  const columns = tableFromArrays({ id: Int32Array.of(1), value: vectorFromArray([2n], 'int64') });
  assert.deepEqual(columns.select(['value']).concat(columns.select(['value'])).toArray(), [{ value: 2n }, { value: 2n }]);
});

test('row projection preserves nullable cells and independent vector contents', () => {
  const spec = schema([field('id', 'int64', false), field('__proto__', 'utf8'), field('values', list('int32'))]);
  const rows = Array.from({ length: 513 }, (_, i) => ({
    id: 9007199254740993n + BigInt(i), ...(i % 3 ? { ['__proto__']: '東京' } : {}),
    values: i % 5 ? [i, i + 1] : null, ignored: true,
  }));
  const table = tableFromRows(rows, spec);
  assert.deepEqual(table.toArray(), rows.map(row => ({
    id: row.id, ['__proto__']: Object.hasOwn(row, '__proto__') ? row.__proto__ : null, values: row.values,
  })));
  assert.throws(() => tableFromRows([...rows, { values: [] }], spec), /required/);
  assert.deepEqual(tableFromRows([{ '11': 11 }, { '2': 2 }]).schema.fields.map(f => f.name), ['2', '11']);
});

test('row getters can shrink, grow or replace rows during a column projection', () => {
  const spec = schema([field('a', 'int32'), field('b', 'int32')]);
  const shrinking = [{ a: 1, get b() { shrinking.pop(); return 3; } }, { a: 2, b: 4 }];
  assert.deepEqual(tableFromRows(shrinking, spec).toArray(), [{ a: 1, b: 3 }, { a: 2, b: null }]);
  const growing = [{ a: 1, get b() { growing.push({ a: 2, b: 4 }); return 3; } }];
  assert.deepEqual(tableFromRows(growing, spec).toArray(), [{ a: 1, b: 3 }]);
  const replaced = [{ a: 1, get b() { replaced[1] = Object.assign(new Date(), { b: 5 }); return 3; } },
    { a: 2, b: 4 }];
  assert.deepEqual(tableFromRows(replaced, spec).toArray(), [{ a: 1, b: 3 }, { a: 2, b: null }]);
  const sparse = [{ a: 1, b: 2 }, , { a: 3, b: 4 }];
  assert.deepEqual(tableFromRows(sparse, spec).get(1), { a: null, b: null });
});

test('top-level getters run before encoding earlier nested values', () => {
  const calls = [];
  const nested = { get value() { calls.push('nested'); return 7; } };
  const bytes = Uint8Array.of(1);
  const row = { nested, bytes, get last() { calls.push('last'); bytes[0] = 2; return true; } };
  const spec = schema([field('nested', struct([field('value', 'int32')])), field('bytes', 'binary'),
    field('last', 'bool')]);
  assert.deepEqual(tableFromRows([row], spec).get(0), { nested: { value: 7 }, bytes: Uint8Array.of(2), last: true });
  assert.deepEqual(calls, ['last', 'nested']);
});

test('numeric typed array views share their original storage', () => {
  for (const Ctor of [Int8Array, Uint8Array, Int16Array, Uint16Array, Int32Array, Uint32Array,
    Float32Array, Float64Array, BigInt64Array, BigUint64Array]) {
    const values = new Ctor(6).subarray(1, 4);
    const vector = vectorFromArray(values);
    values[1] = typeof values[1] === 'bigint' ? 13n : 13;
    assert.equal(vector.buffers[1].buffer, values.buffer);
    assert.deepEqual(vector.toArray(), [...values]);
    assert.equal(vector.slice(1).get(0), values[1]);
    assert.equal(vector.get(3), null);
    assert.equal(vector.get(-1), null);
  }
});

test('validity and boolean bitmaps span byte boundaries and survive repeated slicing', () => {
  const values = Array.from({ length: 35 }, (_, i) => i % 3 === 0 ? null : i % 2 === 0);
  const all = vectorFromArray(values);
  assert.equal(all.nullCount, 12);
  assert.equal(all.buffers[0][0], 0b10110110);
  assert.equal(all.buffers[1][0], 0b00010100);
  const slice = all.slice(1, -2).slice(7, -1);
  assert.deepEqual(slice.toArray(), values.slice(8, -3));
  assert.equal(slice.nullCount, slice.toArray().filter(v => v === null).length);
  assert.equal(slice.buffers[1], all.buffers[1]);
  assert.equal(all.slice(10, 3).length, 0);
});

test('nested objects, lists and missing properties infer nullable columns', () => {
  const rows = [{ a: { x: 2 }, b: [[1, null], []] }, { a: { y: 'hi' }, c: 42n }, {}];
  const table = tableFromRows(rows);
  assert.deepEqual(table.toArray(), [
    { a: { x: 2, y: null }, b: [[1, null], []], c: null },
    { a: { x: null, y: 'hi' }, b: null, c: 42n }, { a: null, b: null, c: null },
  ]);
  assert.deepEqual(tableFromRows([{}, {}]).toArray(), [{}, {}]);
  assert.deepEqual(tableFromRows([{ ['__proto__']: false, constructor: 1 }]).get(0), { ['__proto__']: false, constructor: 1 });
});

test('integer, decimal and time values preserve exact signed and unsigned ranges', () => {
  const cases = [
    ['int8', -128, 127], ['uint8', 0, 255], ['int16', -32768, 32767], ['uint16', 0, 65535],
    ['int32', -(2 ** 31), 2 ** 31 - 1], ['uint32', 0, 2 ** 32 - 1],
    ['int64', -(2n ** 63n), 2n ** 63n - 1n], ['uint64', 0n, 2n ** 64n - 1n],
    [decimal(76, 5, 256), -(10n ** 76n) + 1n, 10n ** 76n - 1n],
    [timestamp('ns'), -(2n ** 63n), 2n ** 63n - 1n],
  ];
  for (const [type, min, max] of cases) {
    const one = typeof min === 'bigint' ? 1n : 1;
    assert.deepEqual(vectorFromArray([min, null, max], type).toArray(), [min, null, max]);
    assert.throws(() => vectorFromArray([max + one], type), RangeError);
    assert.throws(() => vectorFromArray([min - one], type), RangeError);
  }
});

test('schemas enforce types, column lengths and required values', () => {
  const s = schema([field('a', 'int32', false), field('b', 'bool')]);
  assert.throws(() => schema([field('x', 'bool'), field('x', 'int32')]), /Duplicate/);
  assert.throws(() => tableFromArrays({ a: [1], b: [] }, s), /length/);
  assert.throws(() => tableFromArrays({ a: [null], b: [true] }, s), /required/);
  assert.throws(() => tableFromArrays({ a: [1], b: [1] }, s), /boolean/);
  assert.throws(() => tableFromArrays({ a: [1], c: [1] }, s), /Missing/);
  assert.throws(() => tableFromArrays({ a: vectorFromArray([1]), b: [true] }, s), /mismatch/);
  assert.throws(() => vectorFromArray([1.5], 'int32'), /range/);
  assert.throws(() => vectorFromArray([42], 'int64'), /bigint/);
  assert.throws(() => vectorFromArray([[null]], list('int32', false)), /required/);
  assert.throws(() => vectorFromArray([{}], struct([field('x', 'bool', false)])), /required/);
  assert.throws(() => vectorFromArray([new Uint8Array(1)], { kind: 'fixedSizeBinary', byteWidth: 2 }), /binary/);
  assert.throws(() => decimal(39), /decimal/);
  assert.throws(() => field('a', 'unknown'), /Unsupported/);
});

test('table indexing, projection, slicing and concatenation across empty and nonempty batches', () => {
  const s = schema([field('a', 'int32'), field('b', 'utf8')], { source: 'table' });
  const batch = recordBatchFromArrays({ b: ['x', 'y', 'z'], a: [1, 2, 3] }, s);
  const t = new Table(s, [batch.slice(0, 0), batch, batch.slice(1, 1), batch]);
  assert.deepEqual(t.get(3), { a: 1, b: 'x' });
  assert.equal(t.get(6), null);
  assert.equal(t.getChild('bad'), null);
  assert.deepEqual(t.getChild('a').toArray(), [1, 2, 3, 1, 2, 3]);
  assert.deepEqual(t.slice(2, -2).select(['b']).toArray(), [{ b: 'z' }, { b: 'x' }]);
  assert.deepEqual(t.select([]).toArray(), Array(6).fill({}));
  assert.deepEqual(t.select(['b', 'a']).schema.metadata, { source: 'table' });
  assert.throws(() => t.select(['bad']), /Unknown/);
  assert.throws(() => t.concat(tableFromArrays({ a: [2] })), /mismatch/);
  assert.deepEqual(t.slice(0, 2).concat(t.slice(2)).toArray(), t.toArray());
});

test('late slices skip empty batches and projections retain metadata and column views', () => {
  const batch = recordBatchFromArrays({ id: new BigInt64Array([1n, 2n]), label: ['A', 'B'] });
  const tagged = new RecordBatch(batch.schema, batch.columns, 2, { tag: 'last' });
  const empty = batch.slice(0, 0);
  const table = new Table(batch.schema, [...Array(512).fill(batch), empty, empty, tagged, empty], { file: 'events' });
  const tail = table.slice(-2);
  assert.deepEqual(tail.batches, [tagged]);
  assert.equal(tail.batches[0], tagged);
  assert.deepEqual(table.slice(-3).toArray(), [{ id: 2n, label: 'B' }, ...tagged.toArray()]);
  const projected = table.slice(-3).select(['label', 'id']);
  assert.equal(projected.batches[1].columns[0], tagged.columns[1]);
  assert.equal(projected.batches[1].schema, projected.schema);
  assert.deepEqual(projected.batches[1].metadata, { tag: 'last' });
  assert.deepEqual(projected.fileMetadata, { file: 'events' });
  assert.deepEqual(projected.get(1), { label: 'A', id: 1n });
  assert.equal(table.slice(-1).select([]).numRows, 1);
});

test('compacting sliced columns rebases child offsets and reuses fixed-width bytes', () => {
  const all = vectorFromArray(new Int32Array([10, 20, 30, 40]));
  const middle = all.slice(1, 3).compact();
  assert.equal(middle.buffers[1].buffer, all.buffers[1].buffer);
  assert.equal(middle.buffers[1].byteLength, 8);
  assert.equal(middle.offset, 0);
  const nested = vectorFromArray([['before'], ['ok', null], [], null, ['after']]);
  const compact = nested.slice(1, -1).compact();
  assert.deepEqual(compact.toArray(), [['ok', null], [], null]);
  assert.deepEqual(compact.children[0].toArray(), ['ok', null]);
  assert.equal(new TextDecoder().decode(compact.children[0].buffers[2]), 'ok');
});

test('Float16 round trips every bit pattern and rounds halfway values to even', () => {
  const bits = Uint16Array.from({ length: 65536 }, (_, i) => i);
  const encoded = vectorFromArray(new Array(bits.length).fill(0), 'float16');
  encoded.buffers[1].set(new Uint8Array(bits.buffer));
  const roundtrip = vectorFromArray(encoded.toArray(), 'float16');
  const out = new Uint16Array(roundtrip.buffers[1].buffer);
  for (let i = 0; i < out.length; ++i) {
    if ((i & 0x7fff) > 0x7c00) assert.ok(Number.isNaN(roundtrip.get(i)));
    else assert.equal(out[i], i);
  }
  assert.deepEqual(vectorFromArray([-0, 2 ** -25, 2 ** -24, 1 + 2 ** -11, 1 + 3 * 2 ** -11,
    65519.9, 65520, -Infinity], 'float16').toArray(), [-0, 0, 2 ** -24, 1, 1 + 2 ** -9, 65504, Infinity, -Infinity]);
});

test('maps preserve duplicate keys and ordered entries, fixed lists enforce size', () => {
  const type = mapType('utf8', 'int32');
  const entries = [['a', 1], ['a', null]];
  assert.deepEqual(vectorFromArray([new Map([['z', 1]]), entries, null], type).toArray(), [[['z', 1]], entries, null]);
  assert.throws(() => vectorFromArray([[[null, 1]]], type), /entry/);
  assert.throws(() => vectorFromArray([[1]], fixedSizeList('int32', 2)), /length/);
  assert.throws(() => vectorFromArray([[null]], fixedSizeList('int32', 1, false)), /required/);
  assert.deepEqual(vectorFromArray([[], null], fixedSizeList('utf8', 0)).toArray(), [[], null]);
});
