import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createIPCMessageReader, createIPCMessageWriter, dictionaryFromArray,
  field, recordBatchFromArrays, tableFromIPC, tableToIPC, union, vectorFromArray, vectorFromUtf8,
} from '../dist/index.js';

test('transport messages retain dictionary deltas, schema and body limits', () => {
  const batches = [[null, 'A'], ['B', 'A']].map(names =>
    recordBatchFromArrays({ name: dictionaryFromArray(names) }));
  const writer = createIPCMessageWriter(batches[0].schema, { dictionaryColumns: ['name'] });
  const reader = createIPCMessageReader();
  const { header, body } = writer.schema;
  assert.equal(reader.read(header, body), undefined);
  assert.deepEqual(reader.schema, batches[0].schema);
  for (const batch of batches) {
    const messages = [...writer.write(batch)];
    assert.equal(messages.length, 2);
    const [dict, data] = messages;
    assert.equal(reader.read(dict.header, dict.body), undefined);
    assert.deepEqual(reader.read(data.header, data.body).toArray(), batch.toArray());
    assert.throws(() => reader.read(data.header, data.body.subarray(1)), /body length/);
    assert.throws(() => createIPCMessageReader({ maxBodyBytes: 0 }).read(data.header, data.body), /body limit/);
  }
  assert.throws(() => createIPCMessageReader({ maxMetadataBytes: 1 }).read(header, body), /metadata limit/);
});

function transport(batch, options) {
  const writer = createIPCMessageWriter(batch.schema, options);
  const reader = createIPCMessageReader();
  const receive = ({ header, body }) => reader.read(header, body);
  receive(writer.schema);
  const exchange = input => {
    const messages = [...writer.write(input)];
    assert.deepEqual(messages.map(receive).at(-1).toArray(), input.toArray());
    return messages.length;
  };
  return { writer, receive, exchange };
}

test('framed dictionaries retry both initial and incremental batches after a label fails to encode', () => {
  const invalid = vectorFromUtf8({ data: Uint8Array.of(97, 255, 98), valueOffsets: Int32Array.of(0, 1, 2, 3) });
  const batch = name => recordBatchFromArrays({ name });
  const valid = batch(['a', 'b', 'a', null]);
  for (const initial of [true, false]) {
    const { writer, exchange } = transport(valid, { dictionaryColumns: ['name'] });
    if (!initial) exchange(batch(['old']));
    assert.throws(() => [...writer.write(batch(invalid))], TypeError);
    assert.equal(exchange(valid), 2);
    assert.equal(exchange(batch(['a'])), 1);
  }
});

test('a late compression failure leaves all dictionary messages available for retry', () => {
  const batch = recordBatchFromArrays({
    city: ['Berlin'], country: ['Germany'], payload: ['a payload long enough to compress'],
  });
  let fail = true;
  const zstd = { compress(bytes) {
    if (fail) throw new Error('codec unavailable');
    return bytes;
  } };
  const { writer, exchange } = transport(batch, { compression: 'zstd', zstd, dictionaryColumns: ['city', 'country'] });
  assert.throws(() => writer.write(batch).next(), /codec unavailable/);
  fail = false;
  assert.equal(exchange(batch), 3);
  assert.equal(exchange(batch), 1);
});

test('partial delivery keeps yielded dictionaries and guards stale interleaved updates', () => {
  const batch = (city, country) => recordBatchFromArrays({ city: [city], country: [country] });
  const first = batch('Berlin', 'Germany');
  const { writer, receive, exchange } = transport(first, { dictionaryColumns: ['city', 'country'] });
  for (const message of writer.write(first)) {
    receive(message);
    break;
  }
  assert.equal(exchange(first), 2);
  const pending = writer.write(batch('Paris', 'France'));
  receive(pending.next().value);
  assert.equal(exchange(batch('Warsaw', 'Poland')), 3);
  assert.throws(() => pending.next(), /interleaved/i);
  assert.equal(exchange(batch('Paris', 'France')), 2);
  assert.equal(exchange(first), 1);
});

for (const kind of ['denseUnion', 'sparseUnion']) {
  test(kind + ' IPC preserves custom tags, slices and null children', () => {
    const type = union(kind, [field('name', 'utf8'), field('n', 'int32')], [7, 3]);
    const values = ['skip', 4, null, 'A', -1].map(value => ({ typeId: typeof value === 'number' ? 3 : 7, value }));
    const v = vectorFromArray(values, type);
    const batch = recordBatchFromArrays({ x: v.slice(1, 4) });
    for (const format of ['stream', 'file']) {
      const table = tableFromIPC(tableToIPC(batch, format));
      assert.deepEqual(table.getChildAt(0).toArray(), [4, null, 'A']);
      assert.deepEqual(table.getChildAt(0).buffers[0], Uint8Array.of(3, 7, 7));
      assert.deepEqual(table.concat(table).getChildAt(0).compact().toArray(), [4, null, 'A', 4, null, 'A']);
    }
    assert.throws(() => vectorFromArray([{ typeId: 99, value: 1 }], type), /union type id/);
  });
}

test('tiny dictionary slices keep remapping storage proportional to the slice', () => {
  const size = 100_000;
  const column = dictionaryFromArray(Array.from({ length: size }, (_, i) => 'value' + i));
  const batch = recordBatchFromArrays({ name: column.slice(size - 1) });
  const writer = createIPCMessageWriter(batch.schema, { dictionaryColumns: ['name'] });
  const reader = createIPCMessageReader();
  reader.read(writer.schema.header, writer.schema.body);
  const original = globalThis.Int32Array;
  const messages = [];
  try {
    globalThis.Int32Array = new Proxy(original, {
      construct(target, args) {
        assert.notEqual(args[0], size, 'allocated a dictionary-sized code map');
        return Reflect.construct(target, args);
      },
    });
    for (let i = 0; i < 3; i++) messages.push(...writer.write(batch));
  } finally {
    globalThis.Int32Array = original;
  }
  const rows = messages.flatMap(({ header, body }) => reader.read(header, body)?.toArray() ?? []);
  assert.deepEqual(rows, Array(3).fill({ name: 'value99999' }));
});
