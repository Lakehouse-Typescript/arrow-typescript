import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import * as current from 'arrow-typescript';
import { measure } from './measure.mjs';

const baseline = process.env.ARROW_BASELINE
  ? await import(pathToFileURL(process.env.ARROW_BASELINE).href) : current;
const rows = 16384;
const parts = Array.from({ length: 4 }, (_, batch) => {
  const ids = Int32Array.from({ length: rows }, (_, i) => i + batch * rows);
  const columns = { id: ids };
  for (let i = 0; i < 22; i++) {
    columns['label_' + i] = Array.from(ids, n => n % 19 ? 'region-' + i + '-' + (n % 1024) : null);
  }
  columns.amount = Float64Array.from(ids, n => n / 100);
  return current.tableFromArrays(columns);
});
const table = parts[0].concat(...parts.slice(1));
const columns = ['amount', 'id'];
const expected = table.select(columns);

for (const compression of [undefined, 'lz4', 'zstd']) {
  const bytes = current.tableToIPC(table, 'stream', { compression });
  const operations = {};
  for (const [name, read] of Object.entries({
    fullSelect: () => baseline.tableFromIPC(bytes).select(columns),
    projected: () => current.tableFromIPC(bytes, { columns }),
  })) {
    const output = read();
    assert.deepEqual(output.schema, expected.schema);
    assert.equal(output.batches.length, parts.length);
    for (const field of columns) assert.deepEqual(output.getChild(field).toArray(), expected.getChild(field).toArray());
    operations[name] = () => {
      const result = read();
      let sum = result.numRows;
      for (const batch of result.batches) sum += batch.getChild('id').get(0) + batch.getChild('amount').get(rows - 1);
      return sum;
    };
  }
  measure('projection/' + (compression ?? 'plain'), operations);
}
