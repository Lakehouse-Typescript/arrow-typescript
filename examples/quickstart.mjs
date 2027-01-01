import { field, schema, tableFromArrays, tableFromIPC, tableToIPC } from 'arrow-typescript';

const events = schema([
  field('id', 'uint64', false),
  field('city', 'utf8'),
  field('active', 'bool'),
], { source: 'demo' });

const table = tableFromArrays({
  id: [1n, 2n, 3n],
  city: ['Berlin', null, '東京'],
  active: [true, false, true],
}, events);

const bytes = tableToIPC(table, 'file');
const restored = tableFromIPC(bytes, { columns: ['id', 'city'] });
console.log(restored.slice(1).toArray());
// [{ id: 2n, city: null }, { id: 3n, city: '東京' }]
