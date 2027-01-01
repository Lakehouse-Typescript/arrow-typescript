import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createIPCMessageReader, createIPCMessageWriter, dictionaryFromArray, DictionaryVector,
  field, fixedSizeList, inspectIPCBatches, largeList, list, mapType, openIPCFile, openIPCFileAsync, openIPCRangeStream, readIPCStream,
  RecordBatch, schema, struct, Table, tableFromArrays, tableFromIPC, tableToIPC, union, vectorFromArray,
} from 'arrow-typescript';
import { decodeMessage } from '../dist/ipc-metadata.js';

const choice = mode => vectorFromArray([{ typeId: 4, value: 17 }, { typeId: 9, value: 'hi' }],
  union(mode, [field('id', 'int32'), field('word', 'utf8')], [4, 9]));
const batch = (id, city) => {
  const input = tableFromArrays({
    id: Int32Array.of(id, id + 1),
    dense: choice('denseUnion'),
    groups: vectorFromArray([[{ coords: [1, 2], tags: ['t', null] }], null],
      largeList(struct([field('coords', fixedSizeList('int32', 2)), field('tags', list('utf8'))]))),
    unused: dictionaryFromArray(['unselected'.repeat(2000) + id, null]),
    map: vectorFromArray([[['key', 1], ['key', 2]], null], mapType('utf8', 'int32')),
    sparse: choice('sparseUnion'),
    empty: vectorFromArray([null, null], 'null'),
    city: dictionaryFromArray(city),
    total: BigInt64Array.of(BigInt(id), -1n),
  }).batches[0];
  const fields = input.schema.fields.map(f => field(f.name, f.type, f.nullable, { tag: f.name }));
  return new RecordBatch(schema(fields, { version: '2' }), input.columns, 2, { first: String(id) });
};
const first = batch(1, ['Rome', null]);
const input = new Table(first.schema, [first, batch(3, ['Berlin', 'Rome'])], { file: 'wide' });

function compare(actual, expected) {
  assert.deepEqual(actual.schema, expected.schema);
  assert.deepEqual(actual.metadata, expected.metadata);
  assert.equal(actual.numRows, expected.numRows);
  assert.deepEqual(actual.toArray(), expected.toArray());
}

for (const format of ['stream', 'file']) {
  for (const compression of [undefined, 'lz4', 'zstd']) {
    test(format + ' projects nested layouts and dictionary deltas with ' + (compression ?? 'plain buffers'), async () => {
      const bytes = tableToIPC(input, format, { compression });
      const all = tableFromIPC(bytes);
      for (const columns of [[], ['total'], ['city', 'id'], ['map', 'groups', 'dense', 'sparse'], ['empty', 'total', 'city']]) {
        const options = { columns, maxDecodedBytes: 1024 };
        const expected = all.select(columns);
        const projected = tableFromIPC(bytes, options);
        compare(projected, expected);
        assert.deepEqual(projected.fileMetadata, all.fileMetadata);
        assert.equal(projected.batches.length, 2);
        projected.batches.forEach((b, i) => compare(b, expected.batches[i]));
        if (columns.includes('city')) assert.ok(projected.batches[1].getChild('city') instanceof DictionaryVector);
        if (format === 'file') {
          const file = openIPCFile(bytes, options);
          assert.deepEqual(file.schema, expected.schema);
          assert.deepEqual(file.fileMetadata, input.fileMetadata);
          for (const i of [1, 0, 1]) compare(file.readBatch(i), expected.batches[i]);
          const ranged = await openIPCFileAsync({
            size: bytes.length, readAt: async (offset, length) => bytes.slice(offset, offset + length),
          }, options);
          assert.deepEqual(ranged.schema, expected.schema);
          assert.deepEqual(ranged.fileMetadata, input.fileMetadata);
          await Promise.all([1, 0, 1].map(async i => compare(await ranged.readBatch(i), expected.batches[i])));
        } else {
          const stream = await openIPCRangeStream(bytes, options);
          assert.deepEqual(stream.schema, expected.schema);
          assert.deepEqual(stream.sourceSchema, all.schema);
          const selected = await Array.fromAsync(stream.batches);
          assert.equal(selected.length, 2);
          selected.forEach((batch, i) => compare(batch, expected.batches[i]));
          function* fragments() {
            for (let i = 0; i < bytes.length; i += 67) yield bytes.subarray(i, i + 67);
          }
          const batches = await Array.fromAsync(readIPCStream(fragments(), options));
          assert.equal(batches.length, 2);
          batches.forEach((b, i) => compare(b, expected.batches[i]));
        }
      }
      assert.throws(() => tableFromIPC(bytes, { maxDecodedBytes: 1024 }), /decoded buffer limit/);
      assert.throws(() => tableFromIPC(bytes, { columns: ['unused'], maxDecodedBytes: 1024 }), /decoded buffer limit/);
      assert.equal(tableFromIPC(bytes, { columns: [], maxDecodedBytes: 0 }).numRows, 4);
      assert.throws(() => tableFromIPC(bytes, { columns: [], maxBodyBytes: 1 }), /body limit/);
      assert.throws(() => tableFromIPC(bytes, { columns: [], maxMetadataBytes: 1 }), /metadata limit/);
    });
  }
}

test('message projection keeps selected dictionary snapshots across deltas', () => {
  const writer = createIPCMessageWriter(input.schema, { dictionaryColumns: ['city', 'unused'], compression: 'lz4' });
  const columns = ['city', 'total'];
  const reader = createIPCMessageReader({ columns, maxDecodedBytes: 64 });
  columns.length = 0;
  reader.read(writer.schema.header, writer.schema.body);
  const expected = input.select(['city', 'total']);
  assert.deepEqual(reader.schema, expected.schema);
  const batches = [];
  for (const batch of input.batches) for (const frame of writer.write(batch)) {
    const result = reader.read(frame.header, frame.body);
    if (result) batches.push(result);
  }
  assert.equal(batches.length, 2);
  batches.forEach((b, i) => compare(b, expected.batches[i]));
  assert.deepEqual(batches.map(b => b.columns[0].dictionary.length), [1, 2]);
});

test('projection checks schema names before the first batch and preserves schema-only files', () => {
  const empty = new Table(input.schema, []);
  for (const format of ['file', 'stream']) {
    const bytes = tableToIPC(empty, format);
    assert.throws(() => tableFromIPC(bytes, { columns: ['missing'] }), /Unknown column/);
    assert.throws(() => tableFromIPC(bytes, { columns: ['id', 'id'] }), /Duplicate/);
    assert.throws(() => tableFromIPC(bytes, { columns: 'id' }), /array/);
    assert.throws(() => tableFromIPC(bytes, { columns: [1] }), /string/);
    compare(tableFromIPC(bytes, { columns: ['total'] }), empty.select(['total']));
    assert.throws(() => inspectIPCBatches(bytes, { columns: [] }), /all columns/);
  }
});

test('unused payloads stay encoded while descriptor bounds and field lengths are checked', () => {
  const { schema, batches } = tableFromArrays({ extra: new Int32Array(8192), id: new Int32Array(8192).fill(42) });
  const writer = createIPCMessageWriter(schema, { compression: 'lz4' });
  const [message] = writer.write(batches[0]);
  const { header, body } = message;
  function read(options, data = header) {
    const reader = createIPCMessageReader(options);
    reader.read(writer.schema.header, writer.schema.body);
    return reader.read(data, body);
  }
  const options = { columns: ['id'], maxDecodedBytes: 8192 * 4 };
  body[8] ^= 255;
  assert.throws(() => read({}), /LZ4/i);
  assert.equal(read(options).getChild('id').get(8191), 42);
  assert.throws(() => read({ ...options, maxDecodedBytes: 8192 * 4 - 1 }), /decoded buffer limit/);
  for (const [slot, error] of [[1, /field length/], [2, /buffer bounds/]]) {
    const changed = header.slice();
    const batch = decodeMessage(changed).header;
    batch.data.setBigInt64(batch.vector(slot, 16).start, BigInt(body.length + 1), true);
    assert.throws(() => read(options, changed), error);
  }
});

test('selected uncompressed values still share their IPC buffer', () => {
  const bytes = tableToIPC(tableFromArrays({ discard: ['a', 'b'], keep: Int32Array.of(7, 8) }));
  const table = tableFromIPC(bytes, { columns: ['keep'], maxDecodedBytes: 8 });
  assert.equal(table.getChild('keep').buffers[1].buffer, bytes.buffer);
  assert.deepEqual(table.toArray(), [{ keep: 7 }, { keep: 8 }]);
});

test('fragmented stream projection drains unused bytes without retaining the full body', async () => {
  const part = id => tableFromArrays({
    before: [new Uint8Array(65536)], id: Int32Array.of(id), after: [new Uint8Array(65537)],
  });
  const bytes = tableToIPC(part(7).concat(part(8)));
  const options = { columns: ['id'], maxDecodedBytes: 4 };
  function* fragments(end = bytes.length) {
    for (let i = 0; i < end; i += 1024) yield bytes.slice(i, Math.min(i + 1024, end));
  }
  const batches = await Array.fromAsync(readIPCStream(fragments(), options));
  assert.deepEqual(batches.map(b => b.get(0)), [{ id: 7 }, { id: 8 }]);
  for (const batch of batches) assert.ok(batch.getChild('id').buffers[1].buffer.byteLength <= 1024);
  const [contiguous] = await Array.fromAsync(readIPCStream([bytes], options));
  assert.equal(contiguous.getChild('id').buffers[1].buffer, bytes.buffer);

  const counts = { columns: [], maxDecodedBytes: 0 };
  assert.deepEqual((await Array.fromAsync(readIPCStream(fragments(), counts))).map(b => b.numRows), [1, 1]);
  for (const projection of [options, counts]) {
    // Missing the last padding byte plus the eight-byte end marker.
    await assert.rejects(Array.fromAsync(readIPCStream(fragments(bytes.length - 9), projection)), /truncated stream/);
  }
  await assert.rejects(Array.fromAsync(readIPCStream(fragments(), { ...options, maxDecodedBytes: 3 })), /decoded buffer limit/);
  await assert.rejects(Array.fromAsync(readIPCStream(fragments(), { ...counts, maxBodyBytes: 1 })), /body limit/);
});

test('skipped dictionaries still require a base before a delta or non-null indices', () => {
  const writer = createIPCMessageWriter(input.schema, { dictionaryColumns: ['city', 'unused'] });
  const initial = [...writer.write(input.batches[0])];
  const next = [...writer.write(input.batches[1])];
  function withoutBase(frame) {
    const reader = createIPCMessageReader({ columns: ['id'] });
    reader.read(writer.schema.header, writer.schema.body);
    return reader.read(frame.header, frame.body);
  }
  assert.throws(() => withoutBase(initial.at(-1)), /missing dictionary/);
  assert.throws(() => withoutBase(next[0]), /dictionary delta without base/);
});

test('wide schemas resolve names consistently across tables, batches and IPC projections', () => {
  const names = Array.from({ length: 128 }, (_, i) => 'metric_' + i);
  names[9] = '__proto__';
  names[111] = 'constructor';
  const table = tableFromArrays(Object.fromEntries(names.map((name, i) => [name, Int32Array.of(i)])));
  const selected = names.toReversed();
  for (const source of [table, table.batches[0], new Table({ ...table.schema }, table.batches)]) {
    assert.equal(source.getChild('missing'), null);
    assert.equal(source.getChild('constructor').get(0), 111);
    const reversed = source.select(selected);
    assert.equal(reversed.getChildAt(0).get(0), 127);
    assert.equal(reversed.getChild('__proto__').get(0), 9);
    assert.throws(() => source.select(['missing']), /Unknown column/);
    assert.throws(() => source.select(['metric_0', 'metric_0']), /Duplicate field/);
  }
  for (const format of ['file', 'stream']) {
    const bytes = tableToIPC(table, format);
    const decoded = tableFromIPC(bytes, { columns: selected });
    assert.deepEqual(decoded.schema.fields.map(f => f.name), selected);
    assert.equal(decoded.getChildAt(16).get(0), 111);
    assert.throws(() => tableFromIPC(bytes, { columns: ['missing'] }), /Unknown column/);
  }
});
