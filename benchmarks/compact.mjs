import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import * as current from 'arrow-typescript';
import { measure } from './measure.mjs';

const engines = { current };
if (process.env.ARROW_BASELINE) engines.baseline = await import(pathToFileURL(process.env.ARROW_BASELINE).href);

const rows = 100000;
const choices = Array.from({ length: rows + 2 }, (_, i) => ({
  typeId: i % 2 ? 17 : 120, value: i % 11 ? i : null,
}));
const labels = choices.map((_, i) => 'city-' + i);
const capacity = new Int32Array(1000000).fill(42);
const full = {}, sliced = {}, prefix = {};
for (const [name, lib] of Object.entries(engines)) {
  const type = lib.union('denseUnion', [lib.field('i', 'int32'), lib.field('f', 'float64')], [17, 120]);
  const column = lib.vectorFromArray(choices, type);
  const prepare = v => {
    const batch = lib.recordBatchFromArrays({ v });
    const write = () => lib.tableToIPC(batch);
    const bytes = write();
    const decoded = lib.tableFromIPC(bytes).getChild('v');
    assert.deepEqual(decoded.toArray(), v.toArray());
    return () => write().length;
  };
  full[name] = prepare(column);
  sliced[name] = prepare(column.slice(1, -1));
  prefix[name] = prepare(lib.vectorFromArray(labels).slice(0, rows));
  const one = lib.vectorFromBuffers('int32', { length: 1, data: capacity });
  console.log(JSON.stringify({ name: 'compact/one-int32', engine: name, bytes: prepare(one)() }));
}
measure('compact/union-full', full, 10);
measure('compact/utf8-prefix', prefix, 10);
measure('compact/union-slice', sliced);
