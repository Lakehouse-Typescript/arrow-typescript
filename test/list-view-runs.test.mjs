import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createIPCMessageReader, createIPCMessageWriter, DictionaryVector, inspectIPCBatches, largeListView, listView,
  openIPCFileAsync, readIPCStream, runEndEncoded, tableFromArrays, tableFromIPC, tableToIPC, Vector,
  vectorFromArray, vectorFromBuffers,
} from 'arrow-typescript';
import { decodeMessage } from '../dist/ipc-metadata.js';

for (const makeType of [listView, largeListView]) {
  const type = makeType('utf8');
  const positions = values => makeType === listView ? Int32Array.from(values) : BigInt64Array.from(values, BigInt);
  const children = [vectorFromArray(['x', 'a', 'b', 'c', 'omitted', 'd', 'unused'])];
  const input = {
    length: 5, children, valueOffsets: positions([2, 4, 1, 5, 7]), valueSizes: positions([2, 1, 2, 1, 0]),
    nullBitmap: Uint8Array.of(0b11101),
  };
  test(type.kind + ' rebases overlapping, reversed and disjoint ranges without retaining unused child values', () => {
    const column = vectorFromBuffers(type, input);
    const expected = [['b', 'c'], null, ['a', 'b'], ['d'], []];
    assert.deepEqual(column.toArray(), expected);
    assert.deepEqual(column.slice(1).listViewRange(1), { start: 1, size: 2 });
    assert.throws(() => column.listViewRange(5), /row/);
    const packed = column.compact();
    assert.deepEqual(packed.toArray(), expected);
    assert.deepEqual(packed.children[0].toArray(), ['a', 'b', 'c', 'd']);
    const joined = Vector.concat(type, [column.slice(2), column.slice(0, 2)]);
    assert.deepEqual(joined.toArray(), [...expected.slice(2), ...expected.slice(0, 2)]);
    assert.equal(joined.children[0].length, 4);
    assert.equal(column.slice(2, 2).compact().children[0].length, 0);
    const bytes = tableToIPC(tableFromArrays({ column }));
    assert.equal(Buffer.from(bytes).includes('omitted'), false);
    assert.deepEqual(tableFromIPC(bytes).getChild('column').toArray(), expected);
  });
  test(type.kind + ' validates every descriptor including null slots', () => {
    for (const patch of [
      { valueSizes: undefined }, { valueOffsets: positions([0]) }, { valueSizes: positions([2, -1, 2, 1, 0]) },
      { valueOffsets: positions([2, 7, 1, 5, 7]) }, { valueOffsets: positions([-1, 4, 1, 5, 7]) },
    ]) assert.throws(() => vectorFromBuffers(type, { ...input, ...patch }), /short|outside child/);
    assert.throws(() => vectorFromArray([[null]], makeType('utf8', false)), /required list element/);
  });
}

for (const width of ['int16', 'int32', 'int64']) {
  test(width + ' runs preserve logical validity, nested values and partial endpoints', () => {
    const type = runEndEncoded(width, 'utf8');
    const values = ['a', 'a', 'a', null, null, 'b', 'b'];
    const column = vectorFromArray(values, type);
    assert.equal(column.nullCount, 0);
    assert.deepEqual(column.buffers, []);
    assert.deepEqual(column.toArray(), values);
    assert.deepEqual(column.children[0].toArray(), width === 'int64' ? [3n, 5n, 7n] : [3, 5, 7]);
    assert.equal(column.isValid(4), false);
    assert.equal(column.isValid(5), true);
    const middle = column.slice(1, 6).compact();
    assert.deepEqual(middle.toArray(), values.slice(1, 6));
    assert.deepEqual(middle.children[0].toArray().map(Number), [2, 4, 5]);
    const dictionary = new DictionaryVector(vectorFromArray([0, 3, null], 'int16'), column);
    assert.deepEqual(dictionary.toArray(), ['a', null, null]);
    assert.equal(dictionary.isValid(1), false);
    assert.deepEqual(column.slice(2, 2).compact().children.map(v => v.length), [0, 0]);
    const joined = Vector.concat(type, [column.slice(4), column.slice(0, 4)]);
    assert.deepEqual(joined.toArray(), [...values.slice(4), ...values.slice(0, 4)]);
    const nested = vectorFromArray([[1, 1, null], [], null, [2]], listView(runEndEncoded(width, 'int32')));
    assert.deepEqual(nested.slice(0, 3).compact().toArray(), [[1, 1, null], [], null]);
  });
}

test('run-end validation rejects invalid children while a billion-row run stays compressed', () => {
  assert.throws(() => runEndEncoded('uint32', 'int32'), /run-end fields/);
  const type = runEndEncoded('int32', 'utf8');
  const wrap = (length, ends, values) => vectorFromBuffers(type, {
    length, children: [vectorFromArray(ends, 'int32'), vectorFromArray(values, 'utf8')],
  });
  for (const ends of [[0, 4], [3, 3], [2, 1], [2, 3], [2, 5], [null, 4], [4]]) {
    assert.throws(() => wrap(4, ends, ['a', 'b']), /run/);
  }
  assert.throws(() => vectorFromArray(new Array(32768).fill(1), runEndEncoded('int16', 'int32')), /int16/);
  const source = wrap(1e9, [1e9], ['constant']);
  const bytes = tableToIPC(tableFromArrays({ source }));
  assert.ok(bytes.length < 2048);
  const restored = tableFromIPC(bytes).getChild('source');
  assert.deepEqual(restored.slice(-2).compact().toArray(), ['constant', 'constant']);
});

const data = tableFromArrays({
  runs: vectorFromArray(['a', 'a', null, 'b'], runEndEncoded('int16', 'utf8View')),
  views: vectorFromArray([[1], [], null, [5, null]], listView('int32')),
  large: vectorFromArray([['a'], null, [], ['b', null]], largeListView('utf8')),
  id: Int32Array.of(1, 2, 3, 4),
});

test('projecting id skips all list view and run-end payloads in range reads and fragmented streams', async () => {
  for (const compression of [undefined, 'lz4', 'zstd']) {
    const options = { columns: ['id'], maxDecodedBytes: 16 };
    const source = tableToIPC(data, 'file', { compression });
    const [batch] = inspectIPCBatches(source).batches;
    const start = batch.body.byteOffset + batch.buffers.at(-1).offset;
    const file = await openIPCFileAsync({
      size: source.length,
      readAt(offset, length) {
        assert.ok(offset + length <= batch.body.byteOffset || offset >= start);
        return source.subarray(offset, offset + length);
      },
    }, options);
    assert.deepEqual((await file.readBatch(0)).toArray(), data.select(['id']).toArray());
    const stream = tableToIPC(data, 'stream', { compression });
    function* fragments() {
      for (let i = 0; i < stream.length; i += 7) yield stream.subarray(i, i + 7);
    }
    const [full] = await Array.fromAsync(readIPCStream(fragments()));
    assert.deepEqual(full.toArray(), data.toArray());
    const [projected] = await Array.fromAsync(readIPCStream(fragments(), options));
    assert.deepEqual(projected.toArray(), data.select(['id']).toArray());
  }
});

test('projection validates physical child lengths, validity and list view descriptors', () => {
  const writer = createIPCMessageWriter(data.schema);
  const [frame] = writer.write(data.batches[0]);
  const read = (header, body, columns) => {
    const reader = createIPCMessageReader({ columns });
    reader.read(writer.schema.header, writer.schema.body);
    return reader.read(header, body);
  };
  for (const [node, field, value] of [[0, 8, 1n], [1, 8, 1n], [2, 0, 4n]]) {
    const header = frame.header.slice();
    const batch = decodeMessage(header).header;
    batch.data.setBigInt64(batch.vector(1, 16).start + 16 * node + field, value, true);
    assert.throws(() => read(header, frame.body, ['id']), /run-end|length mismatch/);
  }
  const header = frame.header.slice();
  const batch = decodeMessage(header).header;
  const buffer = batch.vector(2, 16).start;
  const body = frame.body.slice();
  const end = Number(batch.data.getBigInt64(buffer + 16, true));
  new DataView(body.buffer).setInt16(end, 0, true);
  assert.throws(() => read(header, body, ['runs']), /run end/);
  batch.data.setBigInt64(buffer + 6 * 16 + 8, 15n, true);
  assert.throws(() => read(header, frame.body, ['id']), /buffer bounds/);
});
