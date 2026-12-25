import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compare, engines, reference } from './runner.mjs';

const root = resolve(process.env.ICEBERG_ROOT, 'dist', 'entrypoints');
const { LocalTable } = await import(pathToFileURL(join(root, 'table.js')).href);
const { scanArrowIPC } = await import(pathToFileURL(join(root, 'arrow.js')).href);
const path = await mkdtemp(join(tmpdir(), 'arrow-bench-'));
const fields = [['id', 'int'], ['city', 'string'], ['amount', 'double'], ['valid', 'boolean']]
  .map(([name, type], i) => ({ id: i + 1, name, type, required: i === 0 }));

function consume(table) {
  let sum = 0;
  for (const batch of table.batches) {
    const id = batch.getChild('id'), city = batch.getChild('city');
    const amount = batch.getChild('amount'), valid = batch.getChild('valid');
    for (let i = 0; i < batch.numRows; i++) {
      sum += id.get(i) + (city.get(i)?.length ?? 0) + (amount.get(i) ?? 0) + Number(valid.get(i));
    }
  }
  return sum;
}

try {
  const empty = await LocalTable.create(path, { type: 'struct', 'schema-id': 0, fields }, { formatVersion: 3 });
  const rows = Array.from({ length: 100000 }, (_, i) => ({
    id: i, city: i % 17 === 0 ? null : ['Berlin', 'London', '東京', 'Rome'][i % 4],
    amount: i % 7 === 0 ? null : i / 100, valid: i % 2 === 0,
  }));
  const table = await empty.append(rows, { format: 'parquet' });
  for (const encoding of ['dictionary', 'utf8']) {
    const chunks = scanArrowIPC(table, { batchSize: 10000, arrowStringEncoding: encoding });
    const bytes = new Uint8Array(Buffer.concat(await Array.fromAsync(chunks)));
    const original = reference.tableFromIPC(bytes);
    assert.equal(reference.DataType.isDictionary(original.schema.fields[1].type), encoding === 'dictionary');
    for (const lib of Object.values(engines)) {
      const decoded = lib.tableFromIPC(bytes);
      for (const { name } of fields) assert.deepEqual([...decoded.getChild(name)], rows.map(row => row[name]));
    }
    compare(encoding + '/open-sample', lib => () => {
      const result = lib.tableFromIPC(bytes);
      let sum = result.numRows;
      for (const b of result.batches) sum += b.getChild('city').get(b.numRows - 1)?.length ?? 0;
      return sum;
    });
    compare(encoding + '/full', lib => () => consume(lib.tableFromIPC(bytes)));
    const sizes = {};
    compare(encoding + '/round-trip', (lib, key) => {
      const roundTrip = () => lib.tableToIPC(lib.tableFromIPC(bytes), 'stream');
      const written = roundTrip();
      sizes[key] = written.length;
      const decoded = reference.tableFromIPC(written);
      for (const { name } of fields) assert.deepEqual([...decoded.getChild(name)], rows.map(row => row[name]));
      return () => roundTrip().at(-1);
    });
    console.log(JSON.stringify({ encoding, inputBytes: bytes.length, outputBytes: sizes }));
  }
} finally {
  await rm(path, { recursive: true, force: true });
}
