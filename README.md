# Arrow TypeScript - Read and write Apache Arrow IPC files and streams

Build Apache Arrow tables from typed columns in TypeScript or JavaScript. Exchange record batches between Node.js and browsers using Arrow IPC files and streams.

Node.js 22.15+ · [`arrow-typescript` on npm](https://www.npmjs.com/package/arrow-typescript) · [Quick start](#quick-start) · [Install from source](#install-from-source) · [Query the same file twice](#query-the-same-file-twice) · [Features](https://github.com/Lakehouse-Typescript/arrow-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/arrow-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

Write three columns to an in-memory Arrow IPC file, then read just `id` and `city`.

```sh
npm install arrow-typescript
```

Save this as `events.mjs` and run `node events.mjs`.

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

`slice(1)` skips the first row, leaving IDs `2n` and `3n`. If you just want the city in the last row, `restored.getChild('city')?.get(2)` reads `東京` directly from the column.

## Exchange geometry columns

Use `arrow-typescript/geo` for [GeoArrow extension types](GUIDE.md#exchange-geometry-columns).
A native point column carries its coordinate system through Arrow IPC. The
second station has an empty point and the third reports a null observation.

```ts
import { tableFromIPC, tableToIPC } from 'arrow-typescript';
import { geometryInfo, geometryRows, geometryTable } from 'arrow-typescript/geo';

const readings = geometryTable([
  { id: 9007199254740993n, geometry: { type: 'Point', coordinates: [13.405, 52.52] } },
  { id: 9007199254740994n, geometry: { type: 'Point', coordinates: [] } },
  { id: 9007199254740995n, geometry: null },
], {
  encoding: 'point',
  metadata: { crs: 'OGC:CRS84', crs_type: 'authority_code' },
});

const received = tableFromIPC(tableToIPC(readings, 'stream'));
console.log(geometryInfo(received).metadata.crs); // OGC:CRS84
console.log(geometryRows(received)[0]?.id); // 9007199254740993n
```

## Read larger datasets

- [Use Zstandard in a browser or Worker](https://github.com/Lakehouse-Typescript/arrow-typescript/blob/main/GUIDE.md#use-zstandard-in-a-browser-or-worker) with a codec supplied by your app.
- [Select columns](https://github.com/Lakehouse-Typescript/arrow-typescript/blob/main/GUIDE.md#read-selected-columns) to decode just the fields you need.
- [Read byte ranges](https://github.com/Lakehouse-Typescript/arrow-typescript/blob/main/GUIDE.md#read-an-ipc-file-by-byte-range) to fetch part of an IPC file from storage.
- [Scan a stored stream](https://github.com/Lakehouse-Typescript/arrow-typescript/blob/main/GUIDE.md#read-a-stored-ipc-stream-by-byte-range) to count rows or fetch selected column buffers.
- [Stream record batches](https://github.com/Lakehouse-Typescript/arrow-typescript/blob/main/GUIDE.md#stream-record-batches) to process data as it arrives.

## Query the same file twice

The [portable orders example](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs/blob/main/docs/guides/portable-orders.md) gives Velox and DataFusion the same IPC file and Substrait plan. Compare the ordered IDs across pages to check both engines read the same rows.

[Column and IPC guide](https://github.com/Lakehouse-Typescript/arrow-typescript/blob/main/GUIDE.md) · [Iceberg scans](https://github.com/Lakehouse-Typescript/arrow-typescript/blob/main/GUIDE.md#read-iceberg-scans) · [Development](https://github.com/Lakehouse-Typescript/arrow-typescript/blob/main/GUIDE.md#development)

## Run the example locally

From the repository root, run `npm run demo` after installing dependencies to try the [local example](examples/quickstart.mjs). The two rows contain city values `null` and `東京`.

## Install from source

From the repository root, build the package and try it in a temporary project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
(cd "$app" && node --input-type=module -e "import { tableFromArrays } from 'arrow-typescript'; console.log(tableFromArrays({ id: [1, 2] }).numRows)")
```

The new table has two rows, so the last command prints `2`.
