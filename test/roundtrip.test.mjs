import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decimal, field, fixedSizeList, largeList, list, mapType, readIPCStream, schema, struct,
  tableFromIPC, tableFromRows, tableToIPC, Vector, vectorFromArray,
} from 'arrow-typescript';

const columns = schema([
  field('id', 'int64', false),
  field('value', 'float64'),
  field('active', 'bool'),
  field('region', 'largeUtf8'),
  field('tax', decimal(22, 4)),
  field('point', fixedSizeList('int32', 3)),
  field('attrs', mapType('utf8', 'int32')),
  field('steps', list(struct([field('blob', 'binary'), field('labels', largeList('utf8'))]))),
]);

test('seeded nested data survives projection, batch slicing, compression, and fragmentation', async () => {
  let seed = 0xdecaf;
  const random = n => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * n);
  };
  const nullable = fn => random(5) === 0 ? null : fn();
  const text = () => ['', '東京', '\uFEFFtest', '\u0000', '🚀', 'ü'.repeat(31)][random(6)];
  const row = () => ({
    id: BigInt(random(2 ** 32)) << 30n,
    value: nullable(() => (random(2 ** 32) - 2 ** 31) / 1e3),
    active: nullable(() => !!random(2)),
    region: nullable(text),
    tax: nullable(() => BigInt(random(2 ** 30) - 2 ** 29) * 10n ** 12n),
    point: nullable(() => Array.from({ length: 3 }, () => nullable(() => random(200)))),
    attrs: nullable(() => Array.from({ length: random(5) }, () => [text(), nullable(() => random(42))])),
    steps: nullable(() => Array.from({ length: random(4) }, () => nullable(() => ({
      blob: nullable(() => Uint8Array.from({ length: random(18) }, () => random(256))),
      labels: nullable(() => Array.from({ length: random(3) }, () => nullable(text))),
    })))),
  });
  for (let run = 0; run < 36; run++) {
    const rows = Array.from({ length: random(60) }, row);
    const table = tableFromRows(rows, columns);
    const pivot = random(rows.length + 1);
    const rotated = table.slice(pivot).concat(table.slice(0, pivot));
    const expected = rows.slice(pivot).concat(rows.slice(0, pivot));
    const format = run % 2 === 0 ? 'file' : 'stream';
    const compression = [undefined, 'lz4', 'zstd'][run % 3];
    const bytes = tableToIPC(rotated, format, { compression });
    const result = tableFromIPC(bytes);
    assert.deepEqual(result.toArray(), expected);
    assert.deepEqual(result.select(['steps']).getChild('steps').toArray(), expected.map(row => row.steps));
    if (format === 'stream') {
      function* chunks() {
        for (let i = 0; i < bytes.length;) {
          const end = i + 1 + random(137);
          yield bytes.subarray(i, end);
          i = end;
        }
      }
      const batches = await Array.fromAsync(readIPCStream(chunks()));
      assert.deepEqual(batches.flatMap(batch => batch.toArray()), expected);
    }
  }
});

test('wide schemas, large metadata strings and byte views survive buffer growth', () => {
  const metadata = { note: '東京✨'.repeat(4096), ['__proto__']: 'preserve' };
  const fields = Array.from({ length: 180 }, (_, i) => field('c' + i, 'int32', true, { key: String(i) }));
  const s = schema(fields, metadata);
  const row = Object.fromEntries(fields.map((f, i) => [f.name, i]));
  const table = tableFromRows([row], s);
  for (const format of ['stream', 'file']) {
    const bytes = tableToIPC(table, format);
    const result = tableFromIPC(bytes.buffer);
    assert.deepEqual(result.schema, s);
    assert.deepEqual(result.get(0), row);
  }
});

test('inconsistent values and metadata fail early', () => {
  assert.throws(() => field('bad', 'utf8', true, { n: 1 }), /metadata/);
  assert.throws(() => schema([], new Map()), /metadata/);
  assert.throws(() => vectorFromArray([1.5], 'int8'), /range/);
  assert.throws(() => vectorFromArray([null], { kind: 'timestamp', unit: 'days' }), /unit/);
  assert.throws(() => Vector.concat('bool', [vectorFromArray([2])]), /mismatch/);
});
