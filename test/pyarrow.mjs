import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Table, RecordBatch, tableFromArrays, decimal, field, fixedSizeList, interval, largeList, list, mapType, openIPCFileAsync, openIPCRangeStream,
  largeListView, listView, runEndEncoded, schema, struct, tableFromIPC, tableFromRows, tableToIPC, timestamp, union,
  Vector, vectorFromArray, vectorFromBuffers,
} from 'arrow-typescript';

const s = schema([
  field('id', 'uint64', false, { source: 'primary' }),
  field('text', 'utf8'), field('ok', 'bool'), field('payload', 'binary'),
  field('tags', list('int16')), field('info', struct([field('x', 'float64')])),
  field('price', decimal(20, 2)), field('at', timestamp('ns', 'UTC')),
  field('day', 'date32'), field('token', { kind: 'fixedSizeBinary', byteWidth: 2 }),
  field('elapsed', { kind: 'duration', unit: 'us' }), field('empty', 'null'),
  field('half', 'float16'), field('wide', 'largeUtf8'), field('largeBytes', 'largeBinary'),
  field('children', largeList('uint8')), field('pair', fixedSizeList('int32', 2)),
  field('pairs', mapType('utf8', 'int32')), field('small', decimal(9, 2, 32)), field('medium', decimal(18, 0, 64)),
  field('offset', interval('monthDayNano')),
], { owner: 'test' });
const rows = [
  { id: 18446744073709551615n, text: '東京🌲', ok: false, payload: Uint8Array.of(255, 0),
    tags: [1, null, -2], info: { x: 1.25 }, price: -12345678901234567890n, at: 1234567890123456789n,
    day: -2, token: Uint8Array.of(1, 2), elapsed: -100n, empty: null, half: -1.25, wide: '🙂', largeBytes: Uint8Array.of(0, 253),
    children: [1, null, 255], pair: [null, 7], pairs: [['a', 1], ['a', null]], small: -123n, medium: 999999999999999999n,
    offset: { months: 2, days: -8, nanoseconds: 9223372036854775807n } },
  { id: 0n, text: null, ok: null, payload: null, tags: null, info: null, price: null,
    at: null, day: null, token: null, elapsed: null, empty: null, half: null, wide: null, largeBytes: null, children: null,
    pair: null, pairs: null, small: null, medium: null, offset: null },
  { id: 42n, text: '', ok: true, payload: new Uint8Array(), tags: [], info: { x: null },
    price: 0n, at: -1n, day: 0, token: Uint8Array.of(0, 0), elapsed: 0n, empty: null, half: 65504, wide: '', largeBytes: new Uint8Array(),
    children: [], pair: [1, 2], pairs: [], small: 0n, medium: -1n,
    offset: { months: -1, days: 4, nanoseconds: -9223372036854775808n } },
];
const table = tableFromRows(rows.slice(0, 2), s).concat(tableFromRows(rows.slice(2), s));
const choice = union('denseUnion', [field('i', 'int64'), field('s', 'utf8')], [5, 9]);
const pairs = mapType('utf8', 'int32');
const views = tableFromArrays({
  choice: vectorFromBuffers(choice, {
    length: 4, typeIds: Uint8Array.of(5, 9, 5, 9), valueOffsets: Int32Array.of(1, 1, 3, 2),
    children: [vectorFromArray([0n, 1n, 2n, null]), vectorFromArray(['skip', 'a', 'b', 'skip'])],
  }),
  pairs: vectorFromBuffers(pairs, {
    length: 4, valueOffsets: Int32Array.of(1, 3, 3, 4, 5), children: [
      vectorFromArray(['skip', 'skip', 'a', 'a', 'b', 'c', 'skip'].map((key, value) => ({ key, value })),
        pairs.child.type).slice(1),
    ],
  }),
});
const byteViews = tableFromArrays({
  text: vectorFromArray(['東京東京', '東京東京!', null, ''], 'utf8View'),
  data: Vector.concat('binaryView', [
    vectorFromArray([new Uint8Array(64).fill(255), null], 'binaryView'),
    vectorFromArray([Uint8Array.of(0, 255), new Uint8Array(32).fill(42)], 'binaryView'),
  ]),
  items: vectorFromArray([[], ['inline', null], null, ['a long string value']], list('utf8View')),
  id: Int32Array.of(10, 20, 30, 40),
});
const repeated = ['a', null];
const encoded = tableFromArrays({
  views: vectorFromArray([[14, 15], null, [12, null, 14], []], listView('int32')),
  large: vectorFromArray([['x'], null, [], ['z', null]], largeListView('utf8')),
  runs16: vectorFromArray(['x', 'x', null, 'z'], runEndEncoded('int16', 'utf8')),
  runs32: vectorFromArray([repeated, repeated, [], null], runEndEncoded('int32', listView('utf8'))),
  runs64: vectorFromArray([1n, null, null, -3n], runEndEncoded('int64', 'int64')),
  id: Int32Array.of(1, 2, 3, 4),
});
const dir = mkdtempSync(join(tmpdir(), 'arrow-interop-'));
try {
  for (const format of ['file', 'stream']) writeFileSync(join(dir, 'ts.' + format), tableToIPC(table, format));
  const dict = tableFromArrays({ label: ['a', null, 'b'] }).concat(tableFromArrays({ label: ['b', 'c'] }));
  for (const format of ['file', 'stream']) {
    writeFileSync(join(dir, 'ts.views.' + format), tableToIPC(views, format));
    writeFileSync(join(dir, 'ts.encoded.' + format), tableToIPC(encoded, format, { compression: 'lz4' }));
    writeFileSync(join(dir, 'ts.bytes.' + format), tableToIPC(byteViews, format, { compression: 'lz4' }));
    writeFileSync(join(dir, 'ts.dict.' + format), tableToIPC(dict, format, { dictionaryColumns: ['label'], compression: 'lz4' }));
  }
  const data = tableFromArrays({ repeated: new Int32Array(80000).fill(42), tiny: new Array(80000).fill(null) },
    schema([field('repeated', 'int32'), field('tiny', 'bool')]));
  const tagged = new RecordBatch(data.schema, data.batches[0].columns, 80000, { batch: 'custom' });
  const compressed = new Table(data.schema, [tagged], { file: 'custom' });
  for (const format of ['file', 'stream']) for (const compression of ['lz4', 'zstd']) {
    const bytes = tableToIPC(compressed, format, { compression });
    assert.ok(bytes.length < 10000);
    writeFileSync(join(dir, 'ts.' + compression + '.' + format), bytes);
  }
  execFileSync(process.env.PYTHON ?? 'python3', [fileURLToPath(new URL('./interop.py', import.meta.url)), dir], { stdio: 'inherit' });
  for (const format of ['file', 'stream']) {
    for (const codec of ['lz4', 'zstd']) {
      const loaded = tableFromIPC(readFileSync(join(dir, 'py.' + codec + '.' + format)));
      assert.deepEqual(loaded.fileMetadata, format === 'file' ? { file: 'custom' } : {});
      assert.deepEqual(loaded.batches[0].metadata, { batch: 'custom' });
      assert.deepEqual(loaded.getChild('repeated').toArray(), data.getChild('repeated').toArray());
      assert.equal(loaded.getChild('tiny').nullCount, 80000);
    }
    for (const version of ['v4', 'v5']) {
      const roundTrip = tableFromIPC(readFileSync(join(dir, version + '.' + format)));
      assert.deepEqual(roundTrip.schema, views.schema);
      assert.deepEqual(roundTrip.toArray(), views.toArray());
      const column = roundTrip.getChild('choice');
      assert.deepEqual(column.buffers[0], Uint8Array.of(5, 9, 5, 9));
      assert.deepEqual(column.compact().children.map(c => c.toArray()), [[1n, null], ['a', 'b']]);
    }
    const bytes = readFileSync(join(dir, 'py.bytes.' + format));
    const shared = readFileSync(join(dir, 'py.encoded.' + format));
    const decodedRuns = tableFromIPC(shared);
    assert.deepEqual(decodedRuns.schema, encoded.schema);
    assert.deepEqual(decodedRuns.toArray(), encoded.toArray());
    assert.deepEqual(tableFromIPC(shared, { columns: ['id'], maxDecodedBytes: 16 }).toArray(),
      encoded.select(['id']).toArray());
    assert.deepEqual(tableFromIPC(tableToIPC(decodedRuns.slice(1, 4), format)).toArray(), encoded.slice(1, 4).toArray());
    const decoded = tableFromIPC(bytes);
    assert.deepEqual(decoded.schema, byteViews.schema);
    assert.deepEqual(decoded.toArray(), byteViews.toArray());
    assert.deepEqual(tableFromIPC(bytes, { columns: ['id'], maxDecodedBytes: 16 }).toArray(),
      byteViews.select(['id']).toArray());
    const result = tableFromIPC(new Uint8Array(readFileSync(join(dir, 'py.' + format))));
    assert.deepEqual(result.schema, s);
    assert.deepEqual(result.toArray(), rows);
    assert.deepEqual(result.batches.map(b => b.numRows), [2, 1]);
    const projection = ['medium', 'tags', 'at', 'id'];
    const subset = tableFromIPC(readFileSync(join(dir, 'py.' + format)), { columns: projection });
    assert.deepEqual(subset.schema, result.select(projection).schema);
    assert.deepEqual(subset.toArray(), result.select(projection).toArray());
    const nested = readFileSync(join(dir, 'nested.' + format));
    assert.deepEqual(tableFromIPC(nested, { columns: ['details'] }).getChild('details').toArray(),
      [{ label: 'a' }, { label: null }, { label: 'b' }]);
    assert.deepEqual(tableFromIPC(nested, { columns: ['id'], maxDecodedBytes: 12 }).getChild('id').toArray(),
      [10, 20, 30]);
    const dict = tableFromIPC(readFileSync(join(dir, 'dict.' + format)));
    assert.deepEqual(dict.getChild('label').toArray(), ['a', null, 'b', 'b', 'c']);
  }
  for (const [name, columns] of [
    ['py.bytes', ['items', 'data']], ['py.bytes', ['id']],
    ['py.encoded', ['runs32', 'large', 'views']], ['py.encoded', ['id']],
    ['py', ['medium', 'tags', 'at', 'id']], ['py', ['offset', 'id']], ['nested', ['details']], ['nested', ['id']],
    ['v4', ['pairs', 'choice']], ['v5', ['pairs']], ['dict', ['label']], ['py.lz4', ['repeated']], ['py.zstd', ['tiny']],
  ]) {
    const streamBytes = readFileSync(join(dir, name + '.stream'));
    const stream = await openIPCRangeStream({
      size: streamBytes.length, readRange: (offset, length) => streamBytes.subarray(offset, offset + length),
    }, { columns, requireEndMarker: true });
    const batches = await Array.fromAsync(stream.batches);
    const bytes = readFileSync(join(dir, name + '.file'));
    const expected = tableFromIPC(bytes, { columns });
    assert.deepEqual(stream.schema, expected.schema);
    assert.equal(batches.length, expected.batches.length);
    const file = await openIPCFileAsync({
      size: bytes.length, readAt: (offset, length) => bytes.subarray(offset, offset + length),
    }, { columns });
    assert.deepEqual(file.fileMetadata, expected.fileMetadata);
    assert.deepEqual(file.schema, expected.schema);
    assert.equal(file.numRecordBatches, expected.batches.length);
    for (let i = file.numRecordBatches - 1; i >= 0; --i) {
      const batch = await file.readBatch(i);
      assert.deepEqual(batch.metadata, expected.batches[i].metadata);
      assert.deepEqual(batches[i].metadata, batch.metadata);
      for (const name of columns) {
        const values = expected.batches[i].getChild(name).toArray();
        assert.deepEqual(batch.getChild(name).toArray(), values);
        assert.deepEqual(batches[i].getChild(name).toArray(), values);
      }
    }
  }
  console.log('PyArrow file and stream interoperability passed in both directions.');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
