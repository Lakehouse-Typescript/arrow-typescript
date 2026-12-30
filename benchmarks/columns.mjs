import assert from 'node:assert/strict';
import { compare, engines, reference } from './runner.mjs';

const chunks = Array.from({ length: 10 }, (_, i) => Int32Array.from({ length: 100000 }, (_, j) => i * 100000 + j));
const tables = new Map();
for (const lib of Object.values(engines)) {
  const parts = chunks.map(x => lib.tableFromArrays({ x }));
  const table = parts[0].concat(...parts.slice(1));
  assert.equal(table.numRows, 1000000);
  assert.equal(table.batches.length, 10);
  assert.equal(table.getChild('x').get(999999), 999999);
  tables.set(lib, table);
}
const stream = reference.tableToIPC(tables.get(reference), 'stream');
compare('int32/open-and-sample', lib => () => {
  const result = lib.tableFromIPC(stream);
  return result.batches[9].getChild('x').get(99999);
}, 10);
compare('int32/lookup-existing-table', lib => {
  const table = tables.get(lib);
  return () => table.getChild('x').get(999999);
}, 20);
compare('int32/contiguous-copy', (lib, key) => {
  const table = tables.get(lib);
  const parts = table.batches.map(b => b.getChild('x'));
  if (key === 'apache') return () => table.getChild('x').toArray()[999999];
  return () => lib.Vector.concat('int32', parts).get(999999);
});
compare('int32/scan', lib => {
  const table = tables.get(lib);
  return () => {
    let total = 0;
    for (const batch of table.batches) {
      const x = batch.getChild('x');
      for (let i = 0; i < x.length; i++) total += x.get(i);
    }
    return total;
  };
});
for (const format of ['stream', 'file']) {
  compare('int32/write-' + format, lib => {
    const table = tables.get(lib);
    const output = reference.tableFromIPC(lib.tableToIPC(table, format));
    assert.deepEqual(output.getChild('x').toArray(), tables.get(reference).getChild('x').toArray());
    return () => lib.tableToIPC(table, format).at(-1);
  });
}

const labels = {
  repeated: i => 'city-' + (i % 20),
  unique: i => 'customer-' + i,
  unicode: i => '東京🌲-' + (i % 100),
  // Same prefix, suffix and length. Only the middle distinguishes these labels.
  region: i => 'region-' + (10 + i % 12) + '-prod',
};
for (const [kind, label] of Object.entries(labels)) {
  const data = Array.from({ length: 100000 }, (_, i) => i % 17 === 0 ? null : label(i));
  compare('utf8/build-' + kind, (lib, key) => {
    const type = key === 'apache' ? new lib.Utf8() : 'utf8';
    const build = () => lib.vectorFromArray(data, type);
    assert.deepEqual([...build()], data);
    return () => build().get(data.length - 1).length;
  });
  // Open a fresh plain column on every run, including the first string decode.
  const input = reference.vectorFromArray(data, new reference.Utf8());
  const bytes = reference.tableToIPC(new reference.Table({ text: input }), 'stream');
  compare('utf8/scan-' + kind, lib => {
    const open = () => lib.tableFromIPC(bytes).getChild('text');
    assert.deepEqual([...open()], data);
    return () => {
      const vector = open();
      let total = 0;
      for (let i = 0; i < vector.length; i++) total += vector.get(i)?.length ?? 0;
      return total;
    };
  });
}

for (const type of ['int32', 'bool']) {
  for (const every of [0, 17, 2]) {
    const values = Array.from({ length: 100000 }, (_, i) =>
      every && i % every === 0 ? null : type === 'bool' ? i % 3 === 0 : i);
    compare(type + '/scan-' + (every ? 'null-every-' + every : 'dense'), (lib, key) => {
      const physical = type === 'int32' ? new reference.Int32() : new reference.Bool();
      const vector = lib.vectorFromArray(values, key === 'apache' ? physical : type);
      assert.deepEqual([...vector], values);
      return () => {
        let total = 0;
        for (let i = 0; i < vector.length; i++) total += Number(vector.get(i) ?? -1);
        return total;
      };
    });
  }
}

const lookup = Array.from({ length: 100000 }, (_, i) => i % 17 === 0 ? null : 'city-' + i % 20);
const bytes = reference.tableToIPC(reference.tableFromArrays({ city: lookup }));
for (const [name, needle] of [['equality-filter', 'city-4'], ['absent-filter', 'city-99'], ['null-filter', null]]) {
  const matching = lookup.flatMap((v, i) => v === needle ? [i] : []);
  compare('dictionary/' + name, lib => {
    const city = lib.tableFromIPC(bytes).getChild('city');
    const filter = city.indicesOf ? () => city.indicesOf(needle) : () => {
      const out = new Uint32Array(city.length);
      let count = 0;
      for (let i = 0; i < city.length; i++) { if (city.get(i) === needle) { out[count++] = i; } }
      return out.subarray(0, count);
    };
    assert.deepEqual([...filter()], matching);
    return () => filter().length;
  }, 5);
}
compare('dictionary/wide-slice', lib => {
  const city = lib.tableFromIPC(bytes).getChild('city');
  const slice = () => city.slice(3, city.length - 7);
  assert.deepEqual([...slice()], lookup.slice(3, -7));
  return () => {
    const part = slice();
    return part.nullCount + part.get(0).length;
  };
}, 50);

const file = reference.tableToIPC(tables.get(reference), 'file');
compare('int32/open-file-last-batch', (lib, key) => {
  if (key === 'apache') return () => lib.RecordBatchReader.from(file).open().readRecordBatch(9).getChild('x').get(99999);
  if (lib.openIPCFile) return () => lib.openIPCFile(file).readBatch(9).getChild('x').get(99999);
  return () => lib.tableFromIPC(file).batches[9].getChild('x').get(99999);
}, 20);
