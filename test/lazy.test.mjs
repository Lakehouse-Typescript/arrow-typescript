import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  ChunkedVector, DictionaryVector, Table, Vector, dictionaryFromArray, field, recordBatchFromArrays,
  list, mapType, schema, struct, tableFromArrays, tableFromIPC, tableToIPC, union, vectorFromArray, vectorFromUtf8,
} from 'arrow-typescript';

test('IPC dictionaries keep indices and decode each accessed string once', () => {
  const input = readFileSync(new URL('./fixtures/dictionary.stream', import.meta.url));
  const v = tableFromIPC(input).getChild('text');
  assert.ok(v instanceof DictionaryVector);
  assert.equal(v.indices.buffers[1].buffer, input.buffer);
  const get = v.dictionary.get.bind(v.dictionary);
  let calls = 0;
  v.dictionary.get = i => { ++calls; return get(i); };
  assert.equal(v.get(2), null);
  assert.equal(calls, 0);
  assert.equal(v.get(0), 'b');
  assert.equal(v.get(3), 'b');
  assert.equal(calls, 1);
  assert.deepEqual(v.slice(1).toArray(), ['a', null, 'b']);
  assert.deepEqual(v.compact().toArray(), v.toArray());
  assert.equal(v.buffers, v.compact().buffers);
});

test('dictionary indices respect null entries, duplicate values, wide codes and invalid ranges', () => {
  const lookup = vectorFromArray(['same', null, 'same', 'z']);
  for (const type of ['uint8', 'int16', 'int32', 'uint32', 'int64', 'uint64']) {
    const codes = [0, 2, 1, 3, null, 0].map(x => x === null || !type.endsWith('64') ? x : BigInt(x));
    const v = new DictionaryVector(vectorFromArray(codes, type), lookup);
    assert.deepEqual(v.toArray(), ['same', 'same', null, 'z', null, 'same']);
    assert.equal(v.nullCount, 2);
    assert.equal(v.slice(1, 4).nullCount, 1);
    assert.deepEqual([...v.indicesOf('same')], [0, 1, 5]);
    assert.deepEqual([...v.indicesOf(null)], [2, 4]);
    assert.deepEqual([...v.slice(1).indicesOf(null)], [1, 3]);
    assert.equal(v.get(-1), null);
    assert.equal(v.get(0.5), null);
  }
  for (const n of [-1, 4]) assert.throws(() => new DictionaryVector(vectorFromArray([n], 'int32'), lookup), /bounds/);
  assert.throws(() => new DictionaryVector(vectorFromArray([1.5]), lookup), /integer/);
  assert.throws(() => new DictionaryVector(vectorFromArray([2n ** 60n]), lookup), /bounds/);
  assert.deepEqual(dictionaryFromArray([null, null]).toArray(), [null, null]);
  assert.deepEqual(dictionaryFromArray(['', null, '猫', '']).dictionary.toArray(), ['', '猫']);
});

test('dictionary lookups compare binary contents across slices and IPC', () => {
  const bytes = Uint8Array.from({ length: 15 }, (_, i) => i).subarray(1, 14);
  const other = bytes.slice();
  other[12]++;
  const indices = vectorFromArray([1, 0, null, 2, 1, 3, 0], 'int16');
  for (const type of ['binary', 'largeBinary', 'binaryView', { kind: 'fixedSizeBinary', byteWidth: 13 }]) {
    const values = vectorFromArray([bytes, other, bytes.slice(), null], type);
    const column = new DictionaryVector(indices, values);
    const restored = tableFromIPC(tableToIPC(tableFromArrays({ column }))).getChild('column');
    for (const v of [column.slice(1), restored.slice(1)]) {
      assert.deepEqual([...v.indicesOf(v.get(0))], [0, 2, 5]);
      assert.deepEqual([...v.indicesOf(bytes)], [0, 2, 5]);
      assert.deepEqual([...v.indicesOf(other)], [3]);
      assert.deepEqual([...v.indicesOf(bytes.subarray(1))], []);
      assert.deepEqual([...v.indicesOf(null)], [1, 4]);
    }
  }
});

test('dictionary filters decode only distinct visible codes on sparse and dense slices', () => {
  for (const length of [4, 10000]) {
    const data = new Uint8Array(length).fill(97);
    data[0] = 255;
    data[length - 1] = 98;
    const dictionary = vectorFromUtf8({ data, valueOffsets: Int32Array.from({ length: length + 1 }, (_, i) => i) });
    const source = new DictionaryVector(vectorFromArray([0, 1, null, length - 1, 1, 0], 'int32'), dictionary);
    const slice = source.slice(1, -1);
    const visited = [];
    const get = dictionary.get.bind(dictionary);
    dictionary.get = index => { visited.push(index); return get(index); };
    assert.deepEqual([...slice.indicesOf('a')], [0, 3]);
    assert.deepEqual(visited, [1, length - 1]);
    assert.deepEqual([...slice.indicesOf(null)], [1]);
    assert.deepEqual([...slice.indicesOf('b')], [2]);
    assert.deepEqual([...source.slice(1, 1).indicesOf('a')], []);
    assert.throws(() => source.indicesOf('a'), TypeError);
  }
});

test('sparse dictionary matches retain only the returned positions', () => {
  const codes = new Uint8Array(10000);
  codes[7777] = 1;
  const labels = new DictionaryVector(vectorFromArray(codes), vectorFromArray(['common', 'rare']));
  const rare = labels.indicesOf('rare');
  assert.deepEqual([...rare], [7777]);
  assert.equal(rare.buffer.byteLength, rare.byteLength);
  assert.equal(labels.indicesOf('missing').buffer.byteLength, 0);
});

test('dictionary lookups compare nested values by field name and entry order', () => {
  const type = struct([field('items', mapType('utf8', list('float64'))), field('id', 'int64')]);
  const items = [['x', [NaN, null]], ['x', [0]]];
  const values = vectorFromArray([{ items, id: 1n }, { items: items.toReversed(), id: 1n }, { items, id: 2n }], type);
  const v = new DictionaryVector(vectorFromArray([1, 0, 2, 0], 'int8'), values);
  assert.deepEqual([...v.indicesOf({ id: 1n, items })], [1, 3]);
  assert.deepEqual([...v.indicesOf(v.get(0))], [0]);
  assert.deepEqual([...v.indicesOf({ items })], []);
  assert.deepEqual([...v.indicesOf({ items, key: 1n })], []);
});

test('dictionary lookups distinguish union value shapes and match NaN', () => {
  const type = union('denseUnion', [field('bytes', 'binaryView'), field('list', list('uint8')),
    field('row', struct([])), field('number', 'float64')]);
  const values = vectorFromArray([new Uint8Array(), [], {}, NaN, 0, -0].map((value, i) =>
    ({ typeId: Math.min(i, 3), value })), type);
  const v = new DictionaryVector(vectorFromArray(Int32Array.of(0, 1, 2, 3, 4, 5)), values);
  for (let i = 0; i < 4; i++) assert.deepEqual([...v.indicesOf(v.get(i))], [i]);
  assert.deepEqual([...v.indicesOf(0)], [4, 5]);
});

test('multi-batch columns use chunk views until contiguous storage is requested', () => {
  const s = schema([field('n', 'int32')]);
  const batches = [[0, 1], [], [null, 3, 4], [5]].map(n => recordBatchFromArrays({ n }, s));
  const table = new Table(s, batches);
  const v = table.getChild('n');
  assert.ok(v instanceof ChunkedVector);
  assert.equal(table.getChild('n'), v);
  assert.equal(v.chunks[0], batches[0].columns[0]);
  assert.deepEqual([5, 0, 2, 4, 3, 1].map(i => v.get(i)), [5, 0, null, 4, 3, 1]);
  assert.equal(v.isValid(2), false);
  assert.equal(v.get(6), null);
  assert.equal(v.get(NaN), null);
  assert.equal(v.isValid(-1), false);
  const expected = [0, 1, null, 3, 4, 5];
  for (let start = -7; start <= 7; ++start) for (let end = -7; end <= 7; ++end) {
    const slice = v.slice(start, end);
    assert.deepEqual([...slice], expected.slice(start, end));
    assert.deepEqual(slice.compact().toArray(), expected.slice(start, end));
  }
  assert.equal(v.compact(), v.compact());
  assert.deepEqual([...new Int32Array(v.buffers[1].buffer)], [0, 1, 0, 3, 4, 5]);
  assert.deepEqual(new Table(s, []).getChild('n').toArray(), []);
});

test('all source and destination bit alignments preserve nullable and boolean slices', () => {
  const rows = Array.from({ length: 88 }, (_, i) => i % 5 === 0 ? null : i % 3 === 0);
  const v = vectorFromArray(rows);
  for (let base = 0; base < 9; base++) for (let offset = 0; offset < 9; offset++) {
    for (const n of [0, 1, 2, 5, 7, 8, 9, 17, 33, 63]) {
      const result = Vector.concat('bool', [v.slice(0, base), v.slice(offset, offset + n)]);
      const expected = rows.slice(0, base).concat(rows.slice(offset, offset + n));
      assert.equal(result.nullCount, expected.filter(x => x === null).length);
      assert.deepEqual(result.toArray(), expected);
    }
  }
});

test('packed UTF-8 adopts Iceberg-shaped input buffers and checks lengths and offsets', () => {
  const valueOffsets = Int32Array.of(0, 3, 3, 4);
  const data = new TextEncoder().encode('猫a');
  const nullBitmap = Uint8Array.of(0b11111101);
  const packed = { length: 3, nullCount: 1, valueOffsets, data, nullBitmap };
  const v = vectorFromUtf8(packed);
  assert.equal(v.buffers[1].buffer, valueOffsets.buffer);
  assert.equal(v.buffers[2].buffer, data.buffer);
  assert.deepEqual(v.toArray(), ['猫', null, 'a']);
  assert.throws(() => vectorFromUtf8({ ...packed, nullCount: 2 }), /null count/);
  assert.throws(() => vectorFromUtf8({ ...packed, length: 4 }), /buffers/);
  assert.throws(() => vectorFromUtf8({ ...packed, valueOffsets: Int32Array.of(0, 3, 2, 4) }), /offset/);
  assert.deepEqual(tableFromIPC(tableToIPC(tableFromArrays({ v }))).getChild('v').toArray(), v.toArray());
});

test('UTF-8 conversion preserves per-value boundaries for arbitrary UTF-16 input', () => {
  const values = ['', null, '\uD800', '\uDC00', 'x'.repeat(64), 'y'.repeat(65), 'é', '\ufeff🦊', '\0'];
  let state = 17;
  for (let i = 0; i < 1000; ++i) {
    let s = '';
    for (let j = 0; j < i % 80; ++j) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      s += String.fromCharCode(state >>> 16);
    }
    values.push(s);
  }
  for (const type of ['utf8', 'largeUtf8']) {
    assert.deepEqual(vectorFromArray(values, type).toArray(), values.map(s => s === null ? null : Buffer.from(s).toString()));
  }
});

test('row materialization preserves prototype-like column names as own properties', () => {
  const table = tableFromArrays({ ['__proto__']: [1], constructor: ['x'], toString: [true] });
  const row = table.get(0);
  assert.equal(Object.getPrototypeOf(row), Object.prototype);
  assert.deepEqual(row, { ['__proto__']: 1, constructor: 'x', toString: true });
});

test('nested dictionary slices count nulls and filter relative to each bitmap offset', () => {
  for (const type of ['int8', 'uint8', 'int16', 'uint16', 'int32', 'uint32', 'int64', 'uint64']) {
    for (const entries of [['a', 'b', 'a'], ['a', null, 'a']]) {
      const values = vectorFromArray(entries);
      const codes = Array.from({ length: 103 }, (_, i) => {
        if (i % 19 === 7) { return null; }
        return type.endsWith('64') ? BigInt(i % 3) : i % 3;
      });
      const indices = vectorFromArray(codes, type);
      // The value in an invalid slot need not be a dictionary code.
      const width = indices.buffers[1].length / indices.length;
      indices.buffers[1].fill(255, 7 * width, 8 * width);
      const source = new DictionaryVector(indices, values);
      const input = codes.map(code => code === null ? null : entries[Number(code)]);
      for (let offset = 0; offset < 8; offset++) {
        const sliced = source.slice(1, -1).slice(offset, -3);
        const expected = input.slice(1, -1).slice(offset, -3);
        assert.equal(sliced.nullCount, expected.filter(x => x === null).length);
        assert.deepEqual(sliced.toArray(), expected);
        for (const needle of [null, 'a', 'b', 'absent']) {
          const positions = expected.flatMap((v, i) => v === needle ? [i] : []);
          assert.deepEqual([...sliced.indicesOf(needle)], positions);
        }
      }
    }
  }
});

test('dictionary filters keep scanning for a late null index after seeing every code', () => {
  const type = struct([field('name', 'utf8')]);
  const values = vectorFromArray([{ name: 'a' }, { name: 'b' }], type);
  const v = new DictionaryVector(vectorFromArray([0, 1, 0, null, 1], 'int32'), values);
  assert.deepEqual([...v.indicesOf(null)], [3]);
  assert.deepEqual([...v.indicesOf({ name: 'absent' })], []);
  assert.deepEqual([...dictionaryFromArray([null, null]).indicesOf(null)], [0, 1]);
});

test('32-bit index validation rejects negative and oversized codes in valid slots', () => {
  const values = vectorFromArray(['one', 'two']);
  for (const codes of [Int32Array.of(-1), Int32Array.of(2), Uint32Array.of(0xffffffff)]) {
    assert.throws(() => new DictionaryVector(vectorFromArray(codes), values), /bounds/);
  }
});
