import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  createIPCMessageWriter, decimal, field, fixedSizeList, largeList, list, mapType, readIPCStream, schema, struct, Table, tableFromArrays, tableFromIPC,
  tableFromRows, tableToIPC, timestamp, vectorFromArray, writeIPCStream,
} from 'arrow-typescript';

const types = [
  ['null', null], ['bool', true], ['utf8', '\uFEFFmañana🦊'], ['binary', Uint8Array.of(0, 1, 2)],
  ['float16', -1.25], ['largeUtf8', '東京🍓'], ['largeBinary', Uint8Array.of(33, 0, 255)],
  [largeList('utf8'), ['1', null]], [fixedSizeList('int16', 2), [null, 3]],
  [mapType('utf8', 'int32'), [['a', 1], ['a', null]]], [decimal(9, 2, 32), -123456789n],
  [decimal(18, 3, 64), 999999999999999999n],
  ['int8', -100], ['uint8', 255], ['int16', -123], ['uint16', 65535],
  ['int32', -2000000], ['uint32', 4294967295], ['int64', -9007199254740993n], ['uint64', 18446744073709551615n],
  ['float32', 1.25], ['float64', -Infinity], ['date32', -1], ['date64', 86400000n],
  [decimal(38, 3), 10n ** 37n], [decimal(76, -1, 256), -(10n ** 75n)],
  [{ kind: 'fixedSizeBinary', byteWidth: 3 }, Uint8Array.of(0, 255, 42)],
  [list('int64'), [1n, null, -4n]], [struct([field('n', list('utf8'))]), { n: ['abc', ''] }],
  ...['s', 'ms', 'us', 'ns'].flatMap(unit => [
    [timestamp(unit, 'Europe/Berlin'), -1n], [{ kind: 'duration', unit }, 42n],
    [{ kind: 'time', unit }, unit === 's' || unit === 'ms' ? 12 : 42n],
  ]),
];
const full = tableFromArrays(Object.fromEntries(types.map(([type, value], i) =>
  ['v' + i, vectorFromArray([value, null, value], type)])));

for (const format of ['file', 'stream']) {
  test(format + ' preserves all supported types and metadata across multiple batches', () => {
    const input = full.concat(full.slice(1), full.slice(0, 1));
    const bytes = tableToIPC(input, format);
    const unaligned = new Uint8Array(bytes.length + 2);
    unaligned.set(bytes, 1);
    const result = tableFromIPC(unaligned.subarray(1, -1));
    assert.deepEqual(result.schema, input.schema);
    assert.deepEqual(result.toArray(), input.toArray());
    assert.deepEqual(result.batches.map(b => b.numRows), [3, 2, 1]);
    assert.deepEqual(tableFromIPC(tableToIPC(result, format)).toArray(), input.toArray());
  });

  test(format + ' preserves empty schemas, empty columns, zero batches and zero-column rows', () => {
    const s = schema([field('a', 'utf8', false, { '': '🍓' })], { label: 'example' });
    for (const table of [new Table(s, []), tableFromArrays({ a: [] }, s), tableFromRows([{}, {}]), tableFromRows([])]) {
      const result = tableFromIPC(tableToIPC(table, format));
      assert.deepEqual(result.schema, table.schema);
      assert.deepEqual(result.toArray(), table.toArray());
      assert.equal(result.batches.length, table.batches.length);
    }
  });

  test(format + ' reads a dictionary fixture produced by Apache Arrow JS 21.2.0', () => {
    const bytes = readFileSync(new URL('./fixtures/dictionary.' + format, import.meta.url));
    const table = tableFromIPC(bytes);
    assert.deepEqual(table.getChild('text').toArray(), ['b', 'a', null, 'b']);
    assert.deepEqual(table.getChild('n').toArray(), [1, -2, 3, 4]);
  });

}

test('incremental writer and reader handle arbitrary chunk boundaries and clean EOF', async () => {
  const table = full.concat(full);
  const chunks = await Array.fromAsync(writeIPCStream(table.schema, table.batches));
  const bytes = Buffer.concat(chunks);
  assert.deepEqual(new Uint8Array(bytes), tableToIPC(table));
  for (const width of [1, 7, 37, bytes.length]) {
    const source = (async function* () {
      for (let i = 0; i < bytes.length; i += width) {
        yield new Uint8Array();
        yield new Uint8Array(bytes.subarray(i, i + width));
      }
    })();
    const batches = await Array.fromAsync(readIPCStream(source));
    assert.deepEqual(batches.flatMap(b => b.toArray()), table.toArray());
  }
  const clean = bytes.subarray(0, -8);
  assert.equal((await Array.fromAsync(readIPCStream([clean]))).length, 2);
  assert.equal(tableFromIPC(clean).numRows, table.numRows);
});

test('early iteration closes upstream without pulling later batches', async () => {
  let closed = false;
  const source = (async function* () {
    try {
      yield full.batches[0];
      assert.fail('unexpected read ahead');
    } finally {
      closed = true;
    }
  })();
  for await (const batch of readIPCStream(writeIPCStream(full.schema, source))) {
    assert.equal(batch.numRows, 3);
    break;
  }
  assert.equal(closed, true);
  await assert.rejects(Array.fromAsync(writeIPCStream(schema([]), full.batches)), /mismatch/);
});

test('rejects truncated or inconsistent IPC data', async () => {
  const stream = tableToIPC(full);
  const file = tableToIPC(full, 'file');
  for (const bad of [new Uint8Array(), stream.subarray(0, 3), stream.subarray(0, -10),
    stream.subarray(0, -1), Uint8Array.of(255, 255, 255, 255, 255, 255, 255, 127)]) {
    assert.throws(() => tableFromIPC(bad), RangeError);
    await assert.rejects(Array.fromAsync(readIPCStream([bad])), RangeError);
  }
  assert.throws(() => tableFromIPC(file.subarray(0, -1)), /trailer/);
  const broken = file.slice();
  new DataView(broken.buffer).setInt32(broken.length - 10, 0x7fffffff, true);
  assert.throws(() => tableFromIPC(broken), /footer/);
  const badOffsets = tableToIPC(tableFromArrays({ s: ['abc', 'd'] }));
  const data = new DataView(badOffsets.buffer);
  const record = 8 + data.getInt32(4, true);
  const body = record + 8 + data.getInt32(record + 4, true);
  data.setInt32(body + 4, -1, true);
  assert.throws(() => tableFromIPC(badOffsets), /offset/);
});

test('concatenation combines sliced buffers for every supported layout', () => {
  const inputs = [full, tableFromIPC(tableToIPC(full, 'file')), tableFromIPC(tableToIPC(full))];
  for (const input of inputs) {
    const combined = input.slice(1, 3).concat(input, input.slice(-1), input.slice(0, 2));
    for (const f of input.schema.fields) {
      const expected = combined.toArray().map(row => row[f.name]);
      assert.deepEqual(combined.getChild(f.name).toArray(), expected);
    }
  }
});

test('legacy V4 streams and files from PyArrow use the four-byte framing prefix', async () => {
  const rows = [{ n: -1n, text: '東京' }, { n: null, text: '' }, { n: 123456789012345678n, text: null }];
  for (const format of ['file', 'stream']) {
    const bytes = readFileSync(new URL('./fixtures/legacy.' + format, import.meta.url));
    assert.deepEqual(tableFromIPC(bytes).toArray(), rows);
    if (format === 'stream') {
      const batches = await Array.fromAsync(readIPCStream([bytes.subarray(0, 2), bytes.subarray(2)]));
      assert.deepEqual(batches[0].toArray(), rows);
    }
  }
});

test('Buffer input with a nonzero offset yields native byte views into the original memory', async () => {
  const data = tableFromArrays({ binary: [Uint8Array.of(9, 8, 7)] });
  const buffer = Buffer.concat([Buffer.alloc(13), tableToIPC(data)]).subarray(13);
  const direct = tableFromIPC(buffer).get(0).binary;
  assert.equal(direct.buffer, buffer.buffer);
  assert.equal(direct.constructor, Uint8Array);
  assert.deepEqual(direct, Uint8Array.of(9, 8, 7));
  const [batch] = await Array.fromAsync(readIPCStream([buffer]));
  assert.deepEqual(batch.toArray(), data.toArray());
});

test('IPC writers and readers agree on the maximum field depth', async () => {
  let type = 'int32', value = 42;
  for (let i = 0; i < 63; i++) {
    type = list(type);
    value = [value];
  }
  const valid = tableFromArrays({ x: [value] }, schema([field('x', type)]));
  const tooDeep = schema([field('x', list(type))]);
  for (const format of ['file', 'stream']) {
    assert.deepEqual(tableFromIPC(tableToIPC(valid, format)).toArray(), [{ x: value }]);
    assert.throws(() => tableToIPC(new Table(tooDeep, []), format), /schema nesting limit/);
  }
  await assert.rejects(writeIPCStream(tooDeep, []).next(), /schema nesting limit/);
  assert.throws(() => createIPCMessageWriter(tooDeep), /schema nesting limit/);
});

test('PyArrow V4 unions consume a validity slot even with modern framing and projection', async () => {
  const values = [1n, 'a', null, 'b'];
  const after = [1n, 2n, 3n, 4n];
  for (const format of ['file', 'stream']) {
    // PyArrow 25.0.1, IpcWriteOptions(metadata_version=MetadataVersion.V4).
    const bytes = readFileSync(new URL('./fixtures/union-v4.' + format, import.meta.url));
    const table = tableFromIPC(bytes);
    for (const name of ['dense', 'sparse']) {
      const col = table.getChild(name);
      assert.deepEqual(col.toArray(), values);
      assert.deepEqual(col.buffers[0], Uint8Array.of(5, 9, 5, 9));
      assert.deepEqual(tableFromIPC(bytes, { columns: [name] }).getChild(name).toArray(), values);
    }
    const options = { columns: ['after'], maxDecodedBytes: 32 };
    assert.deepEqual(tableFromIPC(bytes, options).getChild('after').toArray(), after);
    assert.equal(tableFromIPC(bytes, { columns: [], maxDecodedBytes: 0 }).numRows, 4);
    assert.deepEqual(tableFromIPC(tableToIPC(table, format)).toArray(), table.toArray());
    if (format === 'stream') {
      const [batch] = await Array.fromAsync(readIPCStream([bytes.subarray(0, 5), bytes.subarray(5)]));
      assert.deepEqual(batch.toArray(), table.toArray());
    }
  }
});
