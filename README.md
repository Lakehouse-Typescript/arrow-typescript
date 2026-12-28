# Arrow TypeScript — Apache Arrow IPC files and streams

Build typed columns and exchange Apache Arrow record batches in TypeScript and JavaScript. Read and write Arrow IPC files and streams in Node.js or a browser.

Node.js 22.15+ · [`arrow-typescript` on npm](https://www.npmjs.com/package/arrow-typescript) · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/arrow-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/arrow-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

```sh
npm install arrow-typescript
```

Save this as `events.mjs` and run `node events.mjs`. It writes an IPC file in memory, selects just `id` and `city`, then prints the last two rows.

```ts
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
```

Use `restored.getChild('city')?.get(2)` to read `東京` directly from the column.

## Read larger datasets

- [Use Zstandard in a browser or Worker](https://github.com/Lakehouse-Typescript/arrow-typescript/blob/main/GUIDE.md#use-zstandard-in-a-browser-or-worker) with a codec supplied by your app.
- [Select columns](https://github.com/Lakehouse-Typescript/arrow-typescript/blob/main/GUIDE.md#read-selected-columns) to decode just the fields you need.
- [Read byte ranges](https://github.com/Lakehouse-Typescript/arrow-typescript/blob/main/GUIDE.md#read-an-ipc-file-by-byte-range) to fetch part of an IPC file from storage.
- [Stream record batches](https://github.com/Lakehouse-Typescript/arrow-typescript/blob/main/GUIDE.md#stream-record-batches) to process data as it arrives.

[Column and IPC guide](https://github.com/Lakehouse-Typescript/arrow-typescript/blob/main/GUIDE.md) · [Iceberg scans](https://github.com/Lakehouse-Typescript/arrow-typescript/blob/main/GUIDE.md#read-iceberg-scans) · [Development](https://github.com/Lakehouse-Typescript/arrow-typescript/blob/main/GUIDE.md#development)
