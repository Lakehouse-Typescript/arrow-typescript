import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createIPCMessageReader, createIPCMessageWriter, dictionaryFromArray,
  field, recordBatchFromArrays, tableFromIPC, tableToIPC, union, vectorFromArray,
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
