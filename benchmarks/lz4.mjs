import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import * as current from 'arrow-typescript';
import { measure } from './measure.mjs';

const engines = { current };
if (process.env.ARROW_BASELINE) engines.baseline = await import(pathToFileURL(process.env.ARROW_BASELINE).href);
const rows = 100000;
const ids = Int32Array.from({ length: rows }, (_, i) => i);
let seed = 17;
const cases = {
  labels: { label: Array.from(ids, i => i % 19 ? 'region-' + (i % 1024) : null) },
  mixed: {
    id: ids,
    city: Array.from(ids, i => i % 17 ? 'city-' + (i % 20) : null),
    amount: Float64Array.from(ids, i => i / 100),
    active: Array.from(ids, i => i % 3 === 0),
  },
  timestamps: { time: BigInt64Array.from(ids, i => 1700000000000n + BigInt(i)) },
  constant: { x: new Int32Array(rows).fill(42) },
  noise: { x: Uint32Array.from(ids, () => seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) },
};

for (const [name, columns] of Object.entries(cases)) {
  const options = { compression: 'lz4' };
  const source = engines.baseline ?? current;
  const bytes = source.tableToIPC(source.tableFromArrays(columns), 'stream', options);
  const reads = {}, writes = {};
  for (const [key, lib] of Object.entries(engines)) {
    const table = lib.tableFromArrays(columns);
    const read = () => lib.tableFromIPC(bytes);
    const write = () => lib.tableToIPC(table, 'stream', options);
    assert.deepEqual(write(), bytes);
    const decoded = read();
    for (const [field, values] of Object.entries(columns)) {
      assert.deepEqual(decoded.getChild(field).toArray(), Array.from(values));
    }
    reads[key] = () => read().numRows;
    writes[key] = () => write().length;
  }
  measure('lz4/' + name + '/read', reads, 3);
  measure('lz4/' + name + '/write', writes, 3);
}
