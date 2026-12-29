import assert from 'node:assert/strict';
import { tableFromIPC, tableToIPC } from 'arrow-typescript';
import { geometryTable, geometryRows, transcode } from 'arrow-typescript/geo';
const n = Number(process.argv[2] ?? 20000);
assert.ok(Number.isSafeInteger(n) && n > 0 && n <= 1000000);
const rows = Array.from({ length: n }, (_, i) => ({
  id: 2n ** 53n + BigInt(i),
  name: 'station ' + i,
  geometry: i % 15 ? { type: 'Point', coordinates: [i / 100, i % 90] } : null,
}));
const t = geometryTable(rows, { encoding: 'point' });
const timed = { direct: [], materialized: [] };
for (let i = 0; i < 9; i++) {
  const outputs = {};
  for (const key of i % 2 ? ['direct', 'materialized'] : ['materialized', 'direct']) {
    const start = performance.now();
    outputs[key] = key === 'direct' ? transcode(t, { encoding: 'wkb' }) : geometryTable(geometryRows(t));
    if (i >= 2) {
      timed[key].push(performance.now() - start);
    }
  }
  assert.equal(outputs.direct.getChild('id'), t.getChild('id'));
  assert.deepEqual(geometryRows(tableFromIPC(tableToIPC(outputs.direct))), rows);
  assert.deepEqual(geometryRows(outputs.materialized), rows);
}
const median = times => times.sort((a, b) => a - b)[Math.floor(times.length / 2)].toFixed(2);
console.log('Point to WKB for', n, 'rows with exact IDs and labels. Median over seven runs');
console.log(
  'Reuse attribute buffers',
  median(timed.direct),
  'ms. Materialize every row',
  median(timed.materialized),
  'ms.',
);
