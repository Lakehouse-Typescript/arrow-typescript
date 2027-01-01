import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createIPCMessageReader, createIPCMessageWriter, DictionaryVector, field, inspectIPCBatches, list,
  openIPCFileAsync, readIPCStream, struct, tableFromArrays, tableFromIPC, tableToIPC, Vector,
  vectorFromArray, vectorFromBuffers,
} from 'arrow-typescript';
import { decodeMessage } from '../dist/ipc-metadata.js';

const bytes = text => new TextEncoder().encode(text);

test('byte views inline up to 12 bytes and preserve UTF-8 and binary boundaries', () => {
  const words = ['', null, '東京東京', '東京東京!', '🌲'.repeat(32), '\ufeffabc', '\ud800'];
  const text = vectorFromArray(words, 'utf8View');
  const binary = vectorFromArray(words.map(w => w === null ? null : bytes(w)), 'binaryView');
  assert.equal(vectorFromArray(words).type, 'utf8');
  assert.equal(vectorFromArray([bytes('')]).type, 'binary');
  assert.deepEqual(text.toArray(), [...words.slice(0, -1), '�']);
  assert.deepEqual(text.buffers, binary.buffers);
  assert.deepEqual(text.buffers.map(b => b.length), [1, words.length * 16, 13 + 128]);
  assert.equal(binary.get(2).buffer, binary.buffers[1].buffer);
  assert.equal(binary.get(3).buffer, binary.buffers[2].buffer);
  assert.equal(binary.get(4).byteOffset - binary.get(3).byteOffset, 13);
  assert.equal(text.get(-1), null);
  assert.equal(text.get(words.length), null);
  assert.equal(text.compact(), text);
  assert.deepEqual(text.slice(2, 3).compact().buffers.map(b => b.length), [0, 16]);
  assert.deepEqual(text.slice(4, 4).compact().buffers.map(b => b.length), [0, 0]);
  assert.throws(() => vectorFromArray(['x'], 'binaryView'), /binaryView/);
  assert.throws(() => vectorFromArray([bytes('x')], 'utf8View'), /utf8View/);
});

test('raw views retain overlapping bytes, omit gaps and ignore arbitrary null descriptors', () => {
  const source = bytes('beforeabcdefghijklmnopqrsunused1234567890123after');
  const data = new Uint8Array(1 + 16 * 6).subarray(1);
  const view = new DataView(data.buffer, data.byteOffset);
  const starts = [31, 12, null, 6, 12];
  starts.forEach((start, i) => {
    const pos = i * 16;
    if (start === null) return data.fill(255, pos, pos + 16);
    view.setInt32(pos, 13, true);
    data.set(source.subarray(start, start + 4), pos + 4);
    view.setInt32(pos + 8, 1, true);
    view.setInt32(pos + 12, start, true);
  });
  const original = data.slice();
  const input = vectorFromBuffers('utf8View', {
    length: 5, nullBitmap: Uint8Array.of(0b11011), data, dataBuffers: [bytes('ignored'), source],
  });
  const expected = ['1234567890123', 'ghijklmnopqrs', null, 'abcdefghijklm', 'ghijklmnopqrs'];
  assert.deepEqual(input.toArray(), expected);
  const packed = input.compact();
  assert.deepEqual(packed.buffers.map(b => b.length), [1, 80, 19, 13]);
  assert.equal(packed.buffers[2].buffer, source.buffer);
  assert.deepEqual(packed.buffers[1].subarray(32, 48), new Uint8Array(16));
  assert.deepEqual(packed.toArray(), expected);
  const joined = Vector.concat('utf8View', [input.slice(1, 4), input.slice(0, 2)]);
  assert.deepEqual(joined.toArray(), [...expected.slice(1, 4), ...expected.slice(0, 2)]);
  assert.deepEqual(joined.buffers.map(b => b.length), [1, 80, 19, 13]);
  const stream = tableToIPC(tableFromArrays({ input }));
  for (const gap of ['before', 'unused', 'after', 'ignored']) assert.ok(!Buffer.from(stream).includes(gap));
  assert.deepEqual(tableFromIPC(stream).getChild('input').toArray(), expected);
  assert.deepEqual(data, original);
});

test('view validation checks padding, prefix, length, index and offset before access', () => {
  const [_, views, payload] = vectorFromArray(['short', '0123456789abc'], 'utf8View').buffers;
  const wrap = data => vectorFromBuffers('binaryView', { length: 2, data, dataBuffers: [payload] });
  assert.throws(() => wrap(views.subarray(1)), /short/);
  for (const [offset, value, error] of [
    [0, -1, /length/], [12, 1, /padding/], [20, 0, /prefix/], [24, -1, /outside/],
    [24, 1, /outside/], [28, -1, /outside/], [28, 1, /outside/], [16, 0x7fffffff, /outside/],
  ]) {
    const data = views.slice();
    new DataView(data.buffer).setInt32(offset, value, true);
    assert.throws(() => wrap(data), error);
  }
  const invalid = vectorFromArray([Uint8Array.of(255)], 'binaryView');
  assert.deepEqual(invalid.get(0), Uint8Array.of(255));
  assert.throws(() => vectorFromBuffers('utf8View', { length: 1, data: invalid.buffers[1] }).get(0), TypeError);
});

const input = tableFromArrays({
  nested: vectorFromArray([{ items: ['short', null] }, { items: [] }, null],
    struct([field('items', list('utf8View'))])),
  payload: Vector.concat('binaryView', [
    vectorFromArray([bytes('A'.repeat(500)), null], 'binaryView'),
    vectorFromArray([new Uint8Array(700).fill(255)], 'binaryView'),
  ]),
  label: vectorFromArray(['a', null, '東京東京!'], 'utf8View'),
  id: Int32Array.of(1, 2, 3),
});

for (const format of ['file', 'stream']) {
  for (const compression of [undefined, 'lz4', 'zstd']) {
    test(format + ' reads nested and projected byte views with ' + (compression ?? 'plain buffers'), async () => {
      const encoded = tableToIPC(input, format, { compression });
      const [batch] = inspectIPCBatches(encoded).batches;
      assert.deepEqual(batch.variadicBufferCounts, [0, 2, 1]);
      const result = tableFromIPC(encoded);
      assert.deepEqual(result.schema, input.schema);
      assert.deepEqual(result.toArray(), input.toArray());
      if (!compression) assert.equal(result.getChild('payload').get(2).buffer, encoded.buffer);
      for (const columns of [[], ['id'], ['label', 'nested'], ['payload', 'id']]) {
        const expected = input.select(columns);
        const options = { columns, maxDecodedBytes: columns.length === 0 ? 0 : columns.length === 1 ? 12 : 2048 };
        assert.deepEqual(tableFromIPC(encoded, options).toArray(), expected.toArray());
        if (format === 'file') {
          const reads = [];
          const file = await openIPCFileAsync({
            size: encoded.length,
            readAt(offset, length) {
              reads.push([offset, offset + length]);
              return encoded.subarray(offset, offset + length);
            },
          }, options);
          assert.deepEqual((await file.readBatch(0)).toArray(), expected.toArray());
          if (!columns.includes('payload')) {
            // Two external buffers after the struct, list, inline text and binary views.
            for (const { offset, length } of batch.buffers.slice(7, 9)) {
              const start = batch.body.byteOffset + offset;
              assert.ok(reads.every(([a, b]) => b <= start || a >= start + length));
            }
          }
        } else {
          function* fragments() {
            for (let i = 0; i < encoded.length; i += 13) yield encoded.subarray(i, i + 13);
          }
          const [part] = await Array.fromAsync(readIPCStream(fragments(), options));
          assert.deepEqual(part.toArray(), expected.toArray());
        }
      }
      assert.throws(() => tableFromIPC(encoded, { columns: ['payload'], maxDecodedBytes: 1248 }), /decoded buffer limit/);
    });
  }

  test(format + ' keeps dictionary view counts separate from index buffers', () => {
    const city = new DictionaryVector(vectorFromArray([0, null, 1], 'int8'), input.getChild('label').slice(1));
    const data = tableFromArrays({ city, id: input.getChild('id') });
    const encoded = tableToIPC(data, format);
    const result = tableFromIPC(encoded);
    assert.ok(result.getChild('city') instanceof DictionaryVector);
    assert.deepEqual(result.toArray(), data.toArray());
    assert.deepEqual(tableFromIPC(encoded, { columns: ['id'], maxDecodedBytes: 12 }).toArray(), data.select(['id']).toArray());
  });
}

test('framed readers check variadic counts even for skipped fields and validate only selected values', () => {
  const writer = createIPCMessageWriter(input.schema);
  const [frame] = writer.write(input.batches[0]);
  function read(header, columns) {
    const reader = createIPCMessageReader({ columns });
    reader.read(writer.schema.header, writer.schema.body);
    return reader.read(header, frame.body);
  }
  for (const count of [-1n, 1n << 40n]) {
    const header = frame.header.slice();
    const batch = decodeMessage(header).header;
    batch.data.setBigInt64(batch.vector(4, 8).start + 8, count, true);
    assert.throws(() => read(header, ['id']), /variadic buffer count/);
  }
  const header = frame.header.slice();
  const batch = decodeMessage(header).header;
  batch.data.setUint32(batch.vector(4, 8).start - 4, 2, true);
  assert.throws(() => read(header, []), /missing variadic buffer count/);
  const payload = Number(batch.data.getBigInt64(batch.vector(2, 16).start + 7 * 16, true));
  frame.body[payload] ^= 1;
  assert.throws(() => read(frame.header), /prefix/);
  assert.deepEqual(read(frame.header, ['id']).toArray(), input.select(['id']).toArray());
});

test('UTF-8 encodings follow TextEncoder for lone surrogates and preserve valid pairs', () => {
  const values = ['\ud800', '\udc00', 'A\ud800B', '🌲', 'long value with \udc00'];
  const expected = values.map(value => new TextDecoder().decode(bytes(value)));
  for (const type of ['utf8', 'largeUtf8', 'utf8View']) {
    const column = vectorFromArray(values, type);
    assert.deepEqual(column.toArray(), expected);
    const restored = tableFromIPC(tableToIPC(tableFromArrays({ column })));
    assert.deepEqual(restored.getChild('column').toArray(), expected);
  }
});
