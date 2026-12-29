import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createIPCMessageReader, createIPCMessageWriter, DictionaryVector, field, fixedSizeList, inspectIPCBatches,
  largeList, list, mapType, recordBatchFromArrays, struct,
  tableFromArrays, tableFromIPC, tableToIPC, union, Vector, vectorFromArray, vectorFromBuffers, vectorFromUtf8, writeIPCStream,
} from 'arrow-typescript';
import { decodeMessage } from '../dist/ipc-metadata.js';

for (const kind of ['denseUnion', 'sparseUnion']) {
  const choice = union(kind, [field('n', 'int32'), field('s', 'utf8')], [11, 7]);
  const text = { typeId: 7, value: 'ok' };

  test(kind + ' enforces nullability on the selected child with custom type IDs', () => {
    const type = union(kind, [field('id', 'int32', false), field('note', 'utf8')], [101, 0]);
    const id = { typeId: 101, value: 0 };
    const missing = { typeId: 0, value: null };
    for (const item of [{ typeId: 101, value: null }, { typeId: 101 }, { typeId: 101, value: undefined }]) {
      assert.throws(() => vectorFromArray([missing, item], type), /Null in required field id/);
      assert.throws(() => vectorFromArray([[item]], list(type)), /Null in required field id/);
    }
    const column = vectorFromArray([id, missing, { typeId: 0, value: '' }], type);
    const dictionary = new DictionaryVector(vectorFromArray([0, null, 2], 'int8'), column);
    const batch = recordBatchFromArrays({ column, dictionary });
    for (const format of ['file', 'stream']) {
      const result = tableFromIPC(tableToIPC(batch, format));
      for (const v of result.batches[0].columns) {
        assert.deepEqual(v.toArray(), [0, null, '']);
        assert.deepEqual([...v.buffers[0]], [101, 0, 0]);
      }
    }
  });

  test(kind + ' preserves hidden slots when all alternatives are required', () => {
    const inner = union(kind, [field('number', 'int32', false)], [33]);
    const outer = union('sparseUnion', [field('inner', inner, false), field('flag', 'bool', false)], [7, 2]);
    const active = { typeId: 7, value: { typeId: 33, value: 4 } };
    const flag = { typeId: 2, value: false };
    assert.throws(() => vectorFromArray([flag, { typeId: 7, value: { typeId: 33, value: null } }], outer),
      /Null in required field number/);
    const record = struct([field('choice', outer, false)]);
    const pair = fixedSizeList(outer, 2, false);
    const batch = recordBatchFromArrays({
      record: vectorFromArray([null, { choice: flag }, { choice: active }], record),
      pair: vectorFromArray([null, [active, flag], [flag, active]], pair),
    });
    assert.deepEqual(tableFromIPC(tableToIPC(batch)).toArray(), [
      { record: null, pair: null },
      { record: { choice: false }, pair: [4, false] },
      { record: { choice: 4 }, pair: [false, 4] },
    ]);
  });

  test(kind + ' accepts unused nulls in external buffers for required children', () => {
    const type = union(kind, [field('id', 'int32', false), field('note', 'utf8', false)], [3, 7]);
    const column = vectorFromBuffers(type, {
      length: 2, typeIds: Uint8Array.of(3, 7),
      ...(kind === 'denseUnion' && { valueOffsets: Int32Array.of(0, 1) }),
      children: [vectorFromArray([4, null], 'int32'), vectorFromArray([null, 'ok'], 'utf8')],
    });
    const result = tableFromIPC(tableToIPC(recordBatchFromArrays({ column })));
    assert.deepEqual(result.getChild('column').toArray(), [4, 'ok']);
  });

  test(kind + ' fills hidden child slots without accepting untagged values', () => {
    const record = struct([field('choice', choice, false)]);
    const pair = fixedSizeList(choice, 2, false);
    const outer = union('sparseUnion', [field('choice', choice), field('flag', 'bool')], [5, 9]);
    const batch = recordBatchFromArrays({
      record: vectorFromArray([null, { choice: text }], record),
      pair: vectorFromArray([null, [text, { typeId: 11, value: 3 }]], pair),
      outer: vectorFromArray([{ typeId: 9, value: true }, { typeId: 5, value: text }], outer),
    });
    const result = tableFromIPC(tableToIPC(batch));
    assert.deepEqual(result.toArray(), [
      { record: null, pair: null, outer: true },
      { record: { choice: 'ok' }, pair: ['ok', 3], outer: 'ok' },
    ]);
    assert.deepEqual([...result.getChild('outer').children[0].buffers[0]], [11, 7]);
    assert.throws(() => vectorFromArray([null], choice), /tagged union/);
    assert.throws(() => vectorFromArray([{}], struct([field('choice', choice)])), /tagged union/);
  });

  test(kind + ' dictionary compaction preserves the tag even when a payload looks tagged', () => {
    const payload = struct([field('typeId', 'int32'), field('value', 'utf8')]);
    const type = union(kind, [field('record', payload), field('text', 'utf8')], [42, 77]);
    const value = { typeId: 77, value: 'Hanoi' };
    const values = [{ typeId: 77, value: 'unused' }, { typeId: 42, value }, { typeId: 77, value: null }];
    const indices = vectorFromArray([0, 1, null, 2, 1, 0], 'int8').slice(1, -1);
    const column = new DictionaryVector(indices, vectorFromArray(values, type));
    const items = new DictionaryVector(indices, vectorFromArray(values.map(x => [x]), list(type)));
    assert.deepEqual(column.slice(0, 1).compact().get(0), value);
    for (const format of ['file', 'stream']) {
      const bytes = tableToIPC(recordBatchFromArrays({ column, items }), format);
      assert.ok(!Buffer.from(bytes).includes('unused'));
      const result = tableFromIPC(bytes);
      assert.deepEqual(result.getChild('column').toArray(), [value, null, null, value]);
      assert.deepEqual([...result.getChild('column').buffers[0]], [42, 42, 77, 42]);
      assert.deepEqual(result.getChild('items').toArray(), [[value], null, [null], [value]]);
      assert.deepEqual([...result.getChild('items').children[0].buffers[0]], [42, 77, 42]);
    }
  });

  test(kind + ' keeps missing indices separate from required union arms in selected and mixed batches', async () => {
    const type = union(kind, [field('name', 'utf8', false), field('id', 'int32', false)], [7, 42]);
    const values = vectorFromArray([
      { typeId: 7, value: 'kept' }, { typeId: 42, value: 5 }, { typeId: 7, value: 'unused' },
    ], type);
    const codes = vectorFromArray([2n, 1n, null, 0n, 1n, 2n], 'uint64');
    const selected = tableFromArrays({ choice: new DictionaryVector(codes, values) }).slice(1, -1);
    const empty = selected.slice(1, 2);
    const plain = tableFromArrays({ choice: values.slice(0, 2) });
    const mixed = empty.concat(selected, plain, empty);
    for (const format of ['file', 'stream']) {
      for (const input of [selected, empty, mixed]) {
        const bytes = tableToIPC(input, format);
        assert.equal(Buffer.from(bytes).includes('unused'), false);
        const restored = tableFromIPC(bytes);
        assert.deepEqual(restored.schema, input.schema);
        assert.deepEqual(restored.toArray(), input.toArray());
        const column = restored.batches[0].columns[0];
        assert.ok(column instanceof DictionaryVector);
        if (input === selected) {
          assert.deepEqual(column.indices.toArray(), [0, null, 1, 0]);
          assert.deepEqual([...column.dictionary.buffers[0]], [42, 7]);
        }
      }
      assert.throws(() => tableToIPC(selected, format, { dictionaryColumns: [] }), /nullable union arm/);
      assert.deepEqual(tableFromIPC(tableToIPC(plain, format, { dictionaryColumns: [] })).toArray(), plain.toArray());
    }
    const writer = createIPCMessageWriter(selected.schema);
    assert.throws(() => writer.write(selected.batches[0]).next(), /nullable union arm/);
    await assert.rejects(Array.fromAsync(writeIPCStream(selected.schema, selected.batches)), /nullable union arm/);
  });

  test(kind + ' plain IPC checks visible nested dictionary indices and keeps masked rows', () => {
    const type = union(kind, [field('id', 'int32', false)], [5]);
    const values = vectorFromArray([{ typeId: 5, value: 7 }], type);
    const child = new DictionaryVector(vectorFromArray([0, null, 0], 'int8'), values);
    for (const [container, layout] of [
      [struct([field('choice', type)]), {}],
      [list(type), { valueOffsets: Int32Array.of(0, 1, 2, 3) }],
    ]) {
      const nested = mask => vectorFromBuffers(container, {
        length: 3, children: [child], nullBitmap: Uint8Array.of(mask), ...layout,
      });
      const visible = tableFromArrays({ nested: nested(7) });
      const hidden = tableFromArrays({ nested: nested(5) });
      for (const format of ['file', 'stream']) {
        assert.throws(() => tableToIPC(visible, format), /nullable union arm.*\.(choice|item)/);
        for (const table of [hidden, visible.slice(2)]) {
          assert.deepEqual(tableFromIPC(tableToIPC(table, format)).toArray(), table.toArray());
        }
      }
    }
    const outer = union('sparseUnion', [field('choice', type), field('text', 'utf8')]);
    const nested = vectorFromBuffers(outer, {
      length: 3, typeIds: Uint8Array.of(0, 1, 0), children: [child, vectorFromArray([null, 'ok', null])],
    });
    const table = tableFromArrays({ nested });
    assert.deepEqual(tableFromIPC(tableToIPC(table)).toArray(), table.toArray());
  });
}

test('one logical Int32 shares storage but writes only four data bytes', async () => {
  const data = new Int32Array(1_000_000).fill(42);
  const column = vectorFromBuffers('int32', { length: 1, data });
  const batch = recordBatchFromArrays({ column });
  assert.equal(column.buffers[1].buffer, data.buffer);
  assert.equal(column.compact().buffers[1].buffer, data.buffer);
  assert.equal(column.compact().buffers[1].length, 4);
  const writer = createIPCMessageWriter(batch.schema);
  const [message] = writer.write(batch);
  assert.equal(message.body.length, 8); // Int32 and four bytes of zero padding
  assert.deepEqual([...message.body], [42, 0, 0, 0, 0, 0, 0, 0]);
  const chunks = await Array.fromAsync(writeIPCStream(batch.schema, [batch]));
  assert.ok(chunks.some(chunk => chunk.buffer === data.buffer && chunk.length === 4));
  const stream = tableToIPC(batch);
  assert.deepEqual(Buffer.concat(chunks), Buffer.from(stream));
  assert.equal(tableFromIPC(stream, { maxDecodedBytes: 4 }).get(0).column, 42);
});

test('IPC trims fixed-width values and masks spare bits without touching caller memory', () => {
  const validity = Uint8Array.of(0xfd, 0xff);
  const data = Uint8Array.of(0xff, 0xff);
  const raw = {
    flags: vectorFromBuffers('bool', { length: 3, data, nullBitmap: validity }),
    words: vectorFromBuffers('uint16', { length: 3, data: Uint16Array.of(1, 2, 3, 4), nullBitmap: data }),
    bytes: vectorFromBuffers({ kind: 'fixedSizeBinary', byteWidth: 2 }, {
      length: 3, data: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8),
    }),
  };
  const batch = recordBatchFromArrays(raw);
  const stream = tableToIPC(batch);
  const [layout] = inspectIPCBatches(stream).batches;
  assert.deepEqual(layout.buffers.map(b => b.length), [1, 1, 0, 6, 0, 6]);
  assert.equal(layout.body[layout.buffers[0].offset], 5);
  assert.equal(layout.body[layout.buffers[1].offset], 7);
  assert.deepEqual(tableFromIPC(stream).toArray(), batch.toArray());
  assert.deepEqual(validity, Uint8Array.of(0xfd, 0xff));
  assert.deepEqual(data, Uint8Array.of(0xff, 0xff));
});

test('packed strings, binary, lists and maps exclude unused prefixes and suffixes', () => {
  const data = new TextEncoder().encode('beforeOKafter');
  const valueOffsets = Int32Array.of(6, 8, 13);
  const input = { length: 1, valueOffsets, data };
  const large = { ...input, valueOffsets: BigInt64Array.of(6n, 8n, 13n) };
  const labels = vectorFromArray(['before', 'OK', 'after']);
  const type = mapType('utf8', 'int32');
  const entries = vectorFromArray(labels.toArray().map((key, value) => ({ key, value })), type.child.type);
  const columns = {
    packed: vectorFromUtf8(input),
    text: vectorFromBuffers('utf8', input),
    binary: vectorFromBuffers('binary', input),
    wide: vectorFromBuffers('largeUtf8', large),
    bytes: vectorFromBuffers('largeBinary', large),
    list: vectorFromBuffers(list('utf8'), { length: 1, valueOffsets: Int32Array.of(1, 2, 3), children: [labels] }),
    large: vectorFromBuffers(largeList('utf8'), { length: 1, valueOffsets: BigInt64Array.of(1n, 2n), children: [labels] }),
    map: vectorFromBuffers(type, { length: 1, valueOffsets: Int32Array.of(1, 2), children: [entries] }),
  };
  const batch = recordBatchFromArrays(columns);
  for (const column of Object.values(columns)) {
    const compact = column.compact();
    assert.deepEqual(compact.toArray(), column.toArray());
    assert.equal(compact.valueOffset(0), 0);
    const wide = ['largeUtf8', 'largeBinary', 'largeList'].includes(column.type.kind ?? column.type);
    assert.equal(compact.buffers[1].length, wide ? 16 : 8);
    if (compact.children.length) assert.equal(compact.children[0].length, 1);
    else assert.equal(compact.buffers[2].buffer, data.buffer);
  }
  for (const format of ['stream', 'file']) for (const compression of [undefined, 'lz4', 'zstd']) {
    const bytes = tableToIPC(batch, format, { compression });
    assert.deepEqual(tableFromIPC(bytes).toArray(), batch.toArray());
    for (const marker of ['before', 'after']) assert.equal(Buffer.from(bytes).includes(marker), false);
  }
  assert.deepEqual(valueOffsets, Int32Array.of(6, 8, 13));
  assert.equal(columns.packed.valueOffset(0), 6);
});

test('empty views and zero-based prefixes keep only their logical offsets and payload', () => {
  const data = new TextEncoder().encode('abcdef');
  const valueOffsets = Int32Array.of(0, 1, 6);
  const prefix = vectorFromBuffers('utf8', { length: 1, data, valueOffsets });
  const empty = vectorFromBuffers('utf8', { length: 0, data, valueOffsets: Int32Array.of(5, 6) });
  assert.equal(prefix.compact().buffers[1].buffer, valueOffsets.buffer);
  assert.deepEqual(prefix.compact().buffers.map(b => b.length), [0, 8, 1]);
  assert.equal(empty.compact().valueOffset(0), 0);
  assert.deepEqual(empty.compact().buffers.map(b => b.length), [0, 4, 0]);
});

test('dense union compaction excludes unreferenced child slots and handles gaps', () => {
  const type = union('denseUnion', [field('s', 'utf8'), field('n', 'int32')], [11, 3]);
  const choice = vectorFromBuffers(type, {
    length: 4, typeIds: Uint8Array.of(11, 3, 11, 11, 11), valueOffsets: Int32Array.of(1, 0, 3, 4, 5),
    children: [vectorFromArray(['before', 'x', 'gap', 'y', 'z', 'after']), vectorFromArray([2, 7], 'int32')],
  });
  const compact = choice.compact();
  assert.deepEqual(compact.children.map(c => c.toArray()), [['x', 'y', 'z'], [2]]);
  assert.deepEqual(compact.buffers.map(b => b.length), [4, 16]);
  assert.deepEqual(compact.toArray(), ['x', 2, 'y', 'z']);
  assert.deepEqual(compact.unionEntry(3), { child: 0, row: 2 });
  const bytes = tableToIPC(recordBatchFromArrays({ choice }));
  for (const marker of ['before', 'gap', 'after']) assert.equal(Buffer.from(bytes).includes(marker), false);
  assert.deepEqual(tableFromIPC(bytes).getChild('choice').toArray(), choice.toArray());
});

test('interleaved dense unions share contiguous child ranges across different tags', () => {
  const type = union('denseUnion', [field('n', 'int32'), field('b', 'bool'), field('unused', 'utf8')], [127, 0, 63]);
  const rows = Array.from({ length: 1025 }, (_, i) => ({
    typeId: i % 3 ? 127 : 0, value: i % 7 === 0 ? null : i % 3 ? i : i % 2 === 0,
  }));
  const input = vectorFromArray(rows, type);
  const slice = input.slice(7, -2);
  const compact = slice.compact();
  assert.deepEqual(compact.toArray(), rows.slice(7, -2).map(r => r.value));
  assert.equal(compact.children[0].buffers[1].buffer, input.children[0].buffers[1].buffer);
  assert.equal(compact.children[2].length, 0);
  const pieces = [slice.slice(430), slice.slice(100, 100), slice.slice(0, 430)];
  const combined = Vector.concat(type, pieces);
  assert.deepEqual(combined.toArray(), pieces.flatMap(p => p.toArray()));
  const selected = rows.slice(7, -2);
  const counts = [0, 0, 0];
  selected.slice(430).concat(selected.slice(0, 430)).forEach(({ typeId }, i) => {
    const child = type.typeIds.indexOf(typeId);
    assert.deepEqual(combined.unionEntry(i), { child, row: counts[child]++ });
  });
});

test('external unions reject unknown tags and rebase unused child rows even with exact buffers', () => {
  const child = vectorFromArray(['before', 'value', 'after']);
  for (const kind of ['denseUnion', 'sparseUnion']) {
    const type = union(kind, [field('s', 'utf8')], [127]);
    for (const bad of [0, 128, 255]) {
      assert.throws(() => vectorFromBuffers(type, {
        length: 3, typeIds: Uint8Array.of(127, bad, 127), children: [child], valueOffsets: Int32Array.of(0, 1, 2),
      }), /union offset or type id/);
    }
  }
  const type = union('denseUnion', [field('s', 'utf8')], [127]);
  for (const offset of [0, 1]) {
    const v = vectorFromBuffers(type, {
      length: 1, typeIds: Uint8Array.of(127), valueOffsets: Int32Array.of(offset), children: [child],
    });
    assert.deepEqual(v.compact().children[0].toArray(), [child.get(offset)]);
  }
});

test('rewriting a padded IPC buffer honors the original read limit and trims the new output', () => {
  const batch = recordBatchFromArrays({ v: Int32Array.of(42) });
  const writer = createIPCMessageWriter(batch.schema);
  const [{ header, body }] = writer.write(batch);
  const record = decodeMessage(header).header;
  // Some producers include alignment padding in the data buffer descriptor.
  const descriptor = record.vector(2, 16).start + 16;
  record.data.setBigInt64(descriptor + 8, 8n, true);
  body.fill(0xff, 4);
  function read(maxDecodedBytes) {
    const reader = createIPCMessageReader({ maxDecodedBytes });
    reader.read(writer.schema.header, writer.schema.body);
    return reader.read(header, body);
  }
  assert.throws(() => read(4), /decoded buffer limit/);
  const restored = read(8);
  assert.equal(restored.get(0).v, 42);
  const [rewritten] = writer.write(restored);
  assert.deepEqual([...rewritten.body], [42, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(body[4], 0xff);
});
