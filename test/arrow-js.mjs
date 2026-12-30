import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  dictionaryFromArray, tableFromArrays, field, interval, list, openIPCFileAsync, openIPCRangeStream, schema, struct,
  tableFromIPC, tableFromRows, tableToIPC, vectorFromArray,
} from 'arrow-typescript';

const arrow = await import(process.env.ARROW_JS ? pathToFileURL(process.env.ARROW_JS).href : 'apache-arrow');
for (const format of ['file', 'stream']) {
  test('Apache Arrow JS exchanges all three calendar intervals in a ' + format, () => {
    const table = tableFromArrays({
      months: vectorFromArray([15, null], interval('yearMonth')),
      time: vectorFromArray([{ days: -2, milliseconds: 90000000 }, null], interval('dayTime')),
      span: vectorFromArray([{ months: 4, days: -1, nanoseconds: -4294967297n }, null], interval('monthDayNano')),
    });
    const native = arrow.tableFromIPC(tableToIPC(table, format));
    assert.deepEqual(native.getChild('months').get(0), Int32Array.of(1, 3));
    assert.deepEqual(native.getChild('time').get(0), Int32Array.of(-2, 90000000));
    assert.deepEqual(native.getChild('span').get(0), Int32Array.of(4, -1, -1, -2));
    const result = tableFromIPC(arrow.tableToIPC(native, format));
    assert.deepEqual(result.schema, table.schema);
    assert.deepEqual(result.toArray(), table.toArray());
  });

  test('Apache Arrow JS exchanges UTF-8 and binary views in a ' + format, () => {
    const text = ['short', null, '東京東京', '東京東京!', 'x'.repeat(256)];
    const binary = [Uint8Array.of(0, 255), new Uint8Array(), null, new Uint8Array(13).fill(255), new Uint8Array(12)];
    const table = tableFromArrays({ text: vectorFromArray(text, 'utf8View'), binary: vectorFromArray(binary, 'binaryView') });
    const native = arrow.tableFromIPC(tableToIPC(table, format));
    assert.ok(native.getChild('text').type instanceof arrow.Utf8View);
    assert.ok(native.getChild('binary').type instanceof arrow.BinaryView);
    assert.deepEqual([...native.getChild('text')], text);
    assert.deepEqual([...native.getChild('binary')], binary);
    const source = new arrow.Table({
      text: arrow.vectorFromArray(text, new arrow.Utf8View()),
      binary: arrow.vectorFromArray(binary, new arrow.BinaryView()),
    });
    const result = tableFromIPC(arrow.tableToIPC(source, format));
    assert.deepEqual(result.toArray(), table.toArray());
    assert.deepEqual(result.schema.fields.map(f => f.type), ['utf8View', 'binaryView']);
  });

  test('Apache Arrow JS round-trips sliced dense and sparse unions in a ' + format, () => {
    const source = readFileSync(new URL('./fixtures/union-v4.' + format, import.meta.url));
    const sliced = tableFromIPC(source).slice(1);
    const native = arrow.tableFromIPC(tableToIPC(sliced, format));
    for (const name of ['dense', 'sparse']) assert.deepEqual([...native.getChild(name)], ['a', null, 'b']);
    assert.deepEqual(tableFromIPC(arrow.tableToIPC(native, format)).toArray(), sliced.toArray());
  });

  test('Apache Arrow JS reads ' + format + ' with reordered UTF-8 dictionaries and a delta', () => {
    const data = city => tableFromArrays({ city: dictionaryFromArray(city) });
    const source = data(['a', null, 'b']).concat(data(['b', 'c', 'a']));
    const column = arrow.tableFromIPC(tableToIPC(source, format)).getChild('city');
    assert.ok(arrow.DataType.isDictionary(column.type));
    assert.deepEqual([...column], ['a', null, 'b', 'b', 'c', 'a']);
  });

  test(format + ' reads Apache Arrow JS dictionaries and signed integers', async () => {
    const input = arrow.tableFromArrays({ text: ['b', 'a', null, 'b'], n: new Int32Array([1, -2, 3, 4]) });
    assert.equal(arrow.DataType.isDictionary(input.getChild('text').type), true);
    const bytes = arrow.tableToIPC(input, format);
    const table = tableFromIPC(bytes);
    for (const columns of [['n'], ['text'], []]) {
      const expected = table.select(columns).toArray();
      assert.deepEqual(tableFromIPC(bytes, { columns }).toArray(), expected);
      const source = { size: bytes.length, readAt: (offset, length) => bytes.subarray(offset, offset + length) };
      const batches = format === 'stream'
        ? await Array.fromAsync((await openIPCRangeStream(source, { columns })).batches)
        : [await (await openIPCFileAsync(source, { columns })).readBatch(0)];
      assert.deepEqual(batches.flatMap(batch => batch.toArray()), expected);
    }
    assert.deepEqual(table.getChild('text').toArray(), ['b', 'a', null, 'b']);
    assert.deepEqual(table.getChild('n').toArray(), [1, -2, 3, 4]);
  });

  test('Apache Arrow JS reads ' + format + ' with nested rows, sliced bitmaps and metadata', () => {
    const s = schema([field('a', 'int32', false), field('b', 'bool'), field('l', list('utf8')),
      field('nested', struct([field('id', 'int64')]), true, { id: '7' })], { origin: 'unit' });
    const rows = Array.from({ length: 18 }, (_, i) => ({
      a: i, b: i % 3 === 0 ? null : i % 2 === 0, l: i % 2 === 0 ? [String(i), null] : [],
      nested: i % 4 === 0 ? null : { id: BigInt(i) },
    }));
    const input = tableFromRows(rows, s).slice(3, 17);
    const output = arrow.tableFromIPC(tableToIPC(input, format));
    assert.equal(output.schema.metadata.get('origin'), 'unit');
    assert.equal(output.schema.fields[3].metadata.get('id'), '7');
    assert.equal(output.schema.fields[0].nullable, false);
    for (let i = 0; i < input.numRows; ++i) {
      const row = output.get(i);
      assert.deepEqual({ a: row.a, b: row.b, l: [...row.l], nested: row.nested?.toJSON() ?? null }, rows[i + 3]);
    }
  });
}
