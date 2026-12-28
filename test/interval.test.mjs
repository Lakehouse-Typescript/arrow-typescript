import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createIPCMessageReader, createIPCMessageWriter, interval, list, openIPCFileAsync, tableFromArrays,
  tableFromIPC, tableToIPC, Vector, vectorFromArray, vectorFromBuffers,
} from 'arrow-typescript';
import { decodeMessage } from '../dist/ipc-metadata.js';

const min = -2147483648, max = 2147483647;
const spans = [
  { months: min, days: max, nanoseconds: -(1n << 63n) },
  null,
  { months: max, days: min, nanoseconds: (1n << 63n) - 1n },
];
const months = interval('yearMonth'), time = interval('dayTime'), span = interval('monthDayNano');
const cases = [
  [months, 4, [min, null, max]],
  [time, 8, [{ days: min, milliseconds: max }, null, { days: max, milliseconds: min }]],
  [span, 16, spans],
];

for (const [type, width, values] of cases) {
  test(type.unit + ' keeps signed components through unaligned buffers, slices and concatenation', () => {
    const source = vectorFromArray(values, type);
    assert.deepEqual(source.toArray(), values);
    assert.equal(source.buffers[1].length, width * values.length);
    const data = new Uint8Array(width * 4 + 1).subarray(1);
    data.set(source.buffers[1]);
    const raw = vectorFromBuffers(type, { length: 3, nullBitmap: Uint8Array.of(5), data });
    assert.deepEqual(raw.toArray(), values);
    assert.equal(raw.get(-1), null);
    assert.equal(raw.get(3), null);
    assert.equal(raw.compact().buffers[1].length, width * 3);
    assert.equal(raw.slice(1, 1).compact().buffers[1].length, 0);
    assert.deepEqual(raw.slice(1).compact().toArray(), values.slice(1));
    assert.deepEqual(Vector.concat(type, [raw.slice(1), raw.slice(0, 1)]).toArray(), [null, values[2], values[0]]);
    assert.throws(() => vectorFromBuffers(type, { length: 3, data: data.subarray(0, width * 3 - 1) }), /short/);
  });
}

test('interval builders reject missing, fractional, out-of-range and imprecise components', () => {
  assert.throws(() => interval('ms'), /interval unit/);
  assert.throws(() => vectorFromArray([], { kind: 'interval', unit: 'month' }), /interval unit/);
  for (const invalid of [min - 1, max + 1, 1.5, NaN, Infinity, 1n, '1']) {
    assert.throws(() => vectorFromArray([invalid], months), /int32/);
    assert.throws(() => vectorFromArray([{ days: invalid, milliseconds: 0 }], time), /days/);
    assert.throws(() => vectorFromArray([{ days: 0, milliseconds: invalid }], time), /milliseconds/);
    assert.throws(() => vectorFromArray([{ ...spans[0], months: invalid }], span), /months/);
  }
  assert.throws(() => vectorFromArray([1], time), /interval object/);
  assert.throws(() => vectorFromArray([{ days: 1 }], time), /milliseconds/);
  for (const ns of [undefined, 1, 1n << 63n, -(1n << 63n) - 1n]) {
    assert.throws(() => vectorFromArray([{ ...spans[0], nanoseconds: ns }], span), /nanoseconds/);
  }
});

const input = tableFromArrays({
  ...Object.fromEntries(cases.map(([type, , values]) => [type.unit, vectorFromArray(values, type)])),
  nested: vectorFromArray([spans, null, []], list(span)),
  id: Int32Array.of(1, 2, 3),
});

for (const format of ['file', 'stream']) {
  test(format + ' reads and projects calendar intervals with nested values and compressed buffers', async () => {
    for (const compression of [undefined, 'lz4', 'zstd']) {
      const bytes = tableToIPC(input, format, { compression });
      const decoded = tableFromIPC(bytes);
      assert.deepEqual(decoded.schema, input.schema);
      assert.deepEqual(decoded.toArray(), input.toArray());
      const options = { columns: ['id'], maxDecodedBytes: 12 };
      assert.deepEqual(tableFromIPC(bytes, options).toArray(), input.select(['id']).toArray());
      assert.throws(() => tableFromIPC(bytes, { columns: ['monthDayNano'], maxDecodedBytes: 48 }), /decoded buffer limit/);
      if (format === 'file') {
        const file = await openIPCFileAsync({
          size: bytes.length, readAt: (start, length) => bytes.subarray(start, start + length),
        }, options);
        assert.deepEqual((await file.readBatch(0)).toArray(), input.select(['id']).toArray());
      }
    }
  });
}

test('IPC validates interval units and physical widths even for skipped columns', () => {
  const writer = createIPCMessageWriter(input.schema);
  const header = writer.schema.header.slice();
  const type = decodeMessage(header).header.tables(1)[2].table(3);
  type.data.setInt16(type.slot(0, 2), 3, true);
  assert.throws(() => createIPCMessageReader({ columns: [] }).read(header, writer.schema.body), /interval unit/);
  const reader = createIPCMessageReader({ columns: ['id'] });
  reader.read(writer.schema.header, writer.schema.body);
  const [frame] = writer.write(input.batches[0]);
  const batch = decodeMessage(frame.header).header;
  const buffers = batch.vector(2, 16);
  batch.data.setBigInt64(buffers.start + 5 * 16 + 8, 47n, true);
  assert.throws(() => reader.read(frame.header, frame.body), /buffer bounds/);
});
