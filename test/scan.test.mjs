import assert from 'node:assert/strict';
import test from 'node:test';
import {
  dictionaryFromArray, Table, Vector, tableFromArrays, tableFromIPC, tableToIPC, timestamp, vectorFromArray,
  vectorFromBuffers, vectorFromUtf8,
} from 'arrow-typescript';
import { indexData } from '../dist/dictionary.js';

for (const type of ['utf8', 'largeUtf8']) {
  test(type + ' scans preserve colliding labels, slices and arbitrary read order', () => {
    const labels = ['aa00zz', 'ab00zz', 'aa01zz', 'a猫zz', 'a犬zz', '\ufeffABC', '\x00\x00\x00\x00',
      '', null, '東京', 'a'.repeat(64), 'b'.repeat(65), '🦊'];
    const values = Array.from({ length: 1024 }, (_, i) => labels[Math.floor(i / 4) % labels.length]);
    const v = vectorFromArray(values, type);
    const table = tableFromArrays({ v });
    const read = tableFromIPC(tableToIPC(table)).getChild('v');
    for (const column of [v, read, v.slice(7, -3), read.slice(7, -3).compact()]) {
      const expected = column.length === values.length ? values : values.slice(7, -3);
      Object.freeze(column);
      assert.deepEqual(column.toArray(), expected);
      for (let i = 0; i < expected.length; i++) {
        const index = (i * 241) % expected.length;
        assert.equal(column.get(index), expected[index]);
      }
      assert.deepEqual([...column], expected);
    }
  });
}

test('cached UTF-8 labels are compared with the bytes that were decoded', () => {
  const valueOffsets = Int32Array.from({ length: 129 }, (_, i) => i * 6);
  const data = new TextEncoder().encode('abcxyz'.repeat(128));
  const v = vectorFromUtf8({ valueOffsets, data });
  for (let i = 0; i < 16; i++) assert.equal(v.get(0), 'abcxyz');
  data[2] = 100;
  assert.equal(v.get(0), 'abdxyz');
  assert.equal(v.get(1), 'abcxyz');
  data[8] = 0xff;
  assert.throws(() => v.get(1), TypeError);
  assert.equal(v.get(2), 'abcxyz');
});

test('packed UTF-8 validates unseen bytes even when a matching label is cached', () => {
  const valueOffsets = Int32Array.from({ length: 257 }, (_, i) => i * 6);
  const data = new TextEncoder().encode('abcxyz'.repeat(256));
  data[200 * 6 + 2] = 0xff;
  const v = vectorFromUtf8({ valueOffsets, data });
  for (let i = 0; i < 200; i++) assert.equal(v.get(i), 'abcxyz');
  assert.throws(() => v.get(200), TypeError);
  assert.equal(v.get(201), 'abcxyz');
  assert.throws(() => v.get(200), TypeError);
});

test('unique strings and repeated values across chunks retain their own bytes', () => {
  const rows = Array.from({ length: 2048 }, (_, i) => i < 1024 ? 'item-' + i : 'same');
  const left = tableFromArrays({ text: rows.slice(0, 1024) });
  const right = tableFromArrays({ text: rows.slice(1024) });
  const chunks = new Table(left.schema, [...left.batches, ...right.batches]).getChild('text');
  for (const vector of [chunks, chunks.compact(), vectorFromArray(rows)]) {
    assert.deepEqual(vector.toArray(), rows);
    assert.deepEqual(vector.slice(511).toArray(), rows.slice(511));
  }
});

test('dense and nullable scalar scans preserve nested slice offsets and bounds', () => {
  for (const [type, convert] of [
    ['int32', Number], ['float64', n => n / 8], ['bool', n => n % 3 === 0], ['float16', Number],
    ['uint64', n => (1n << 63n) + BigInt(n)], [timestamp('ns'), n => -(1n << 60n) + BigInt(n)],
    ['date32', Number], [{ kind: 'time', unit: 'us' }, BigInt], ['utf8', n => 'scan-' + n],
  ]) {
    for (const every of [0, 1, 2, 17, 37]) {
      const rows = Array.from({ length: 97 }, (_, i) => every && i % every === 0 ? null : convert(i));
      const source = vectorFromArray(rows, type);
      const sliced = source.slice(3, 91).slice(6, -1);
      const joined = Vector.concat(type, [sliced.slice(0, 27), sliced.slice(27)]);
      const bytes = tableToIPC(tableFromArrays({ sliced }), 'file');
      const decoded = tableFromIPC(bytes).getChild('sliced');
      for (const vector of [sliced, joined, sliced.compact(), decoded]) {
        assert.ok(vector instanceof Vector);
        assert.deepEqual(vector.toArray(), rows.slice(9, 90));
        for (const i of [-1, 0.25, NaN, Infinity, '1', vector.length, 2 ** 32]) assert.equal(vector.get(i), null);
      }
    }
  }
});

test('null-free subranges keep numeric offsets and edge values on unaligned buffers', () => {
  const expected = [-0, NaN, -Infinity, Infinity, 5.5];
  const bytes = new Uint8Array(1 + 8 * 7);
  const view = new DataView(bytes.buffer, 1);
  expected.forEach((value, i) => view.setFloat64((i + 1) * 8, value, true));
  const v = vectorFromBuffers('float64', { length: 7, data: bytes.subarray(1), nullBitmap: Uint8Array.of(0x3e) });
  assert.deepEqual(v.toArray(), [null, ...expected, null]);
  const dense = v.slice(1, -1);
  assert.equal(dense.nullCount, 0);
  assert.deepEqual(dense.toArray(), expected);
  assert.deepEqual(dense.compact().toArray(), expected);
});

test('unaligned IPC slices share one aligned copy per data or offset buffer', () => {
  const text = ['first', 'a', null, '猫', 'last'];
  const table = tableFromArrays({
    id: Int32Array.of(1, 2, 3, 4, 5),
    half: vectorFromArray([1, 1.5, null, -0, 5], 'float16'),
    label: text, wide: vectorFromArray(text, 'largeUtf8'), city: dictionaryFromArray(text),
  });
  const file = tableToIPC(table, 'file');
  const bytes = new Uint8Array(file.length + 1).subarray(1);
  bytes.set(file);
  const source = tableFromIPC(bytes);
  const slice = source.slice(1).slice(1, -1);
  assert.deepEqual(slice.toArray(), table.toArray().slice(2, 4));
  const physical = v => v.indices ?? v;
  for (const name of ['id', 'half', 'label', 'wide', 'city']) {
    const full = physical(source.getChild(name));
    const part = physical(slice.getChild(name));
    assert.equal(part.buffers[1].buffer, bytes.buffer);
    assert.equal((part.numbers ?? part.offsets).buffer, (full.numbers ?? full.offsets).buffer);
  }
  const codes = slice.getChild('city').indices;
  assert.equal(indexData(codes).buffer, codes.numbers.buffer);
  assert.deepEqual(tableFromIPC(tableToIPC(slice)).toArray(), slice.toArray());
});

test('short utf8 strings preserve code point boundaries and reject invalid bytes in every lane', () => {
  const samples = ['\0', '\x7f', '\u0080', '\u07ff', '\u0800', '\ud7ff', '\ud800', '\udfff',
    '\ue000', '\ufeff', '\uffff', '\u{10000}', '\u{10ffff}'];
  const values = [7, 8, 9, 15, 16, 17, 63, 64, 65].flatMap(length =>
    samples.map(s => 'x'.repeat(length - s.length) + s));
  for (const type of ['utf8', 'largeUtf8']) {
    const vector = vectorFromArray(values, type);
    assert.deepEqual(vector.buffers[2], new Uint8Array(Buffer.concat(values.map(s => Buffer.from(s)))));
    assert.deepEqual(vector.toArray(), values.map(s => Buffer.from(s).toString()));
  }
  for (const length of [7, 12, 15, 16]) {
    for (let i = 0; i < length; i++) {
      const data = new Uint8Array(length).fill(65);
      data[i] = 0xff;
      const vector = vectorFromUtf8({ data, valueOffsets: Int32Array.of(0, length) });
      assert.throws(() => vector.get(0), TypeError);
    }
  }
});

test('a partial encodeInto result preserves the rest of each long string', t => {
  const encode = TextEncoder.prototype.encodeInto;
  t.mock.method(TextEncoder.prototype, 'encodeInto', function (text, output) {
    return encode.call(this, text, output.subarray(0, 65));
  });
  const values = [
    'x'.repeat(64) + '🌼東京', 'é'.repeat(72), 'x'.repeat(73) + 'Данные',
    'ascii'.repeat(20), null, 'next',
  ];
  for (const type of ['utf8', 'largeUtf8', 'utf8View']) {
    const vector = vectorFromArray(values, type);
    assert.deepEqual(vector.toArray(), values);
    const table = tableFromArrays({ text: vector });
    assert.deepEqual(tableFromIPC(tableToIPC(table)).getChild('text').toArray(), values);
  }
});

test('frozen dictionary and multi-batch columns allow reads and lazy compaction', () => {
  const left = Object.freeze(dictionaryFromArray(['Hanoi', null]));
  const right = Object.freeze(dictionaryFromArray(['Berlin', '東京']));
  const table = tableFromArrays({ city: left }).concat(tableFromArrays({ city: right }));
  const city = Object.freeze(table.getChild('city'));
  assert.equal(city.get(2), 'Berlin');
  assert.equal(city.isValid(1), false);
  assert.deepEqual(city.slice(1, 3).toArray(), [null, 'Berlin']);
  assert.deepEqual(city.toArray(), ['Hanoi', null, 'Berlin', '東京']);
  assert.deepEqual(city.compact().toArray(), city.toArray());
  assert.equal(city.compact(), city.compact());
  assert.equal(left.buffers, left.compact().buffers);
  assert.deepEqual(tableFromIPC(tableToIPC(table)).toArray(), table.toArray());
});

test('byte columns use the same values for inference, validity, sizing and encoding', () => {
  for (const type of [undefined, 'utf8', 'largeUtf8', 'utf8View', 'binary', 'largeBinary', 'binaryView']) {
    const binary = type === 'binary' || type === 'largeBinary' || type === 'binaryView';
    const convert = text => binary && text !== null ? new TextEncoder().encode(text) : text;
    const expected = [null, 'ñ', '東京'.repeat(8), '', null, 'last'].map(convert);
    const reads = expected.map(() => 0);
    const values = expected.slice();
    expected.forEach((value, i) => Object.defineProperty(values, i, {
      get() { return reads[i]++ === 0 ? value : convert('😀'); },
    }));
    const column = vectorFromArray(values, type);
    assert.deepEqual(column.toArray(), expected);
    assert.equal(column.nullCount, 2);
    assert.deepEqual(reads, expected.map(() => 1));
    const ipc = tableToIPC(tableFromArrays({ column }));
    assert.deepEqual(tableFromIPC(ipc).getChild('column').toArray(), expected);
  }
});

test('UTF-8 cache hits validate every byte across unaligned word and stride boundaries', () => {
  for (const size of [4, 5, 7, 8, 9, 12, 13, 15, 16, 17, 31, 32, 33, 63, 64]) {
    const data = new Uint8Array(128 * size + 3).fill(97).subarray(3);
    const valueOffsets = Int32Array.from({ length: 129 }, (_, i) => i * size);
    const column = vectorFromUtf8({ valueOffsets, data });
    const expected = 'a'.repeat(size);
    for (let i = 0; i < 16; i++) { assert.equal(column.get(i), expected); }
    for (let j = 0; j < size; j++) {
      data[j] = 0xff;
      assert.throws(() => column.get(0), TypeError);
      data[j] = 97;
      assert.equal(column.get(0), expected);
    }
  }
});

test('UTF-8 builders preserve boundaries across pages, long strings and nulls', () => {
  const samples = ['a'.repeat(64), '名'.repeat(64), 'x'.repeat(65), '🌲'.repeat(33), null,
    '東京', '', '\ud800', '\udc00', '\ufeff', 'x'.repeat(7)];
  const input = Array.from({ length: 4097 }, (_, i) => samples[i % samples.length]);
  input.splice(3000, 0, '🥭'.repeat(40000));
  const chunks = input.map(s => Buffer.from(s ?? ''));
  const bytes = new Uint8Array(Buffer.concat(chunks));
  const expected = input.map(s => s === null ? null : Buffer.from(s).toString());
  for (const type of ['utf8', 'largeUtf8']) {
    const v = vectorFromArray(input, type);
    assert.deepEqual(v.buffers[2], bytes);
    assert.deepEqual(v.toArray(), expected);
    assert.deepEqual(tableFromIPC(tableToIPC(tableFromArrays({ v }), 'file')).getChild('v').toArray(), expected);
  }
});

test('inference reads all-null and binary array accessors only once', () => {
  for (const item of [null, new Uint8Array([5, 9, 255])]) {
    let reads = 0;
    const input = [null, item];
    Object.defineProperty(input, 1, { get() { return reads++ === 0 ? item : 'changed'; } });
    const v = vectorFromArray(input);
    assert.equal(v.type, item === null ? 'null' : 'binary');
    assert.deepEqual(v.toArray(), [null, item]);
    assert.equal(reads, 1);
  }
});
