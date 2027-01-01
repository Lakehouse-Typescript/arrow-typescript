# Arrow columns, IPC and streaming guide

[Project overview](README.md) · [Quick start](README.md#quick-start) · [Features](FEATURES.md)

[Columns](#build-and-access-columns) · [Projection](#read-selected-columns) · [Byte ranges](#read-an-ipc-file-by-byte-range) · [Streaming](#stream-record-batches) · [Iceberg](#read-iceberg-scans) · [Types](#format-support) · [Development](#development)

## Build and access columns

`vectorFromArray(values, type?)` creates an Arrow vector. Typed numeric arrays
retain their width and share storage with the vector. Regular arrays infer
Float64 for numbers, Int64 for bigints, UTF-8 for strings, and Boolean for
booleans. Use explicit fields for empty or all-null input when the intended
type is known. Missing row properties and undefined values become null.

```ts
import { decimal, list, tableFromArrays, timestamp, vectorFromArray } from 'arrow-typescript';

const readings = tableFromArrays({
  station: new Int32Array([1, 2]),
  labels: vectorFromArray([['north', 'outdoor'], []], list('utf8')),
  price: vectorFromArray([1299n, null], decimal(10, 2)),
  observed: vectorFromArray([1000000000n, 2000000000n], timestamp('ns', 'UTC')),
});

console.log(readings.getChild('price')?.get(0)); // 1299n represents 12.99
```

- `tableFromRows(rows, schema?)` accepts objects. An explicit schema selects
  fields in schema order. `recordBatchFromArrays` creates one batch.
- `new Table(schema, batches)` combines batches with the same schema.
  `concat` preserves batch boundaries. Iteration yields plain row objects.
  `Vector.concat(type, columns)` combines matching vectors directly from their buffers.
- `get(i)` reads one value or row and returns null for an out-of-range index.
  `getChild(name)` returns a column. Multi-batch tables cache a `ChunkedVector`
  that shares the batches. Access `.chunks` for per-batch loops or call
  `.compact()` for contiguous storage.
- `slice(start, end)` uses an exclusive end, accepts negative indices and shares
  buffers. `vector.compact()` rebases a slice for serialization.
- Treat shared input arrays and IPC bytes as immutable for the lifetime of
  their views. Binary values are byte views. Copy a view with `new Uint8Array(view)`
  when you need separate ownership.

### Keep row types through projection

`tableFromArrays` and `recordBatchFromArrays` infer scalar columns and typed
vectors. Pass a schema to either factory or to `tableFromRows` to use its field
types. `RowOf<typeof schemaValue>` gives the corresponding row type.

```ts
import { field, schema, tableFromRows, type RowOf } from 'arrow-typescript';

const readings = schema([field('station', 'utf8'), field('count', 'int64')]);
const data = tableFromRows([{ station: 'Oslo', count: 42n }], readings);
const first: RowOf<typeof readings> | null = data.get(0);
const names = data.select(['station']).slice(0, 10);
for (const row of names) console.log(row.station?.toUpperCase());
```

Literal column lists keep just the selected keys across batches, slices and
iteration. In `['id', ...extra]` and `[...extra, 'id']`, the result always
includes `id`. Names chosen at runtime are optional. IPC projections keep the
selected names and use `unknown` values because the input supplies its schema.
Use `as const` on a shared column list to keep its literal names.

## Exchange geometry columns

The `arrow-typescript/geo` entry point implements the
[GeoArrow storage format](https://geoarrow.org/format.html) and
[extension metadata](https://geoarrow.org/extension-types.html).
Use native coordinates for points, lines, polygons and their three multi
forms. The default `wkb` encoding supports mixed shapes and recursive
geometry collections. Each field records its encoding and coordinate system.

```ts
import { field } from 'arrow-typescript';
import { geometryRows, geometryTable, transcode } from 'arrow-typescript/geo';

const track = geometryTable([{
  vehicle: 42n,
  geometry: { type: 'LineString', coordinates: [[1, 2, 0], [2, 3, 8]] },
}], {
  encoding: 'linestring',
  dimensions: 'XYM',
  fields: [field('vehicle', 'int64', false)],
});

const binary = transcode(track, { encoding: 'wkb' });
console.log(geometryRows(binary)[0]?.geometry);
```

Choose `XY`, `XYZ`, `XYM` or `XYZM` for native coordinates. The default
`separated` layout stores a float64 vector per axis. The `interleaved`
layout stores a fixed-size list per point. For three ordinates, set
`dimensions: 'XYM'` to treat the last value as a measure. A null geometry
is a missing value. An empty point has `coordinates: []` in a row and a
tuple of NaNs in Arrow.

Use `geometryInfo(table, column)` to inspect a field or `iterGeometryRows`
to read one row at a time. Choose a column by name when the table contains
multiple geometry fields. `transcode` converts just that column, preserving
attribute vectors, batch boundaries and metadata. Treat shared buffers as
immutable while both tables are in use.

For a custom schema, build a field with `geometryField('shape', options)`
and get its description with `inspectGeometryField`. Pass the description
to `encodeGeometry` or `decodeGeometry` for individual values.
`encodeWKB` and `decodeWKB` handle both ISO WKB byte orders.
`inspectGeometry` reports the dimensions and whether a shape is empty.

Use a PROJJSON object for `metadata.crs`, or a string with `crs_type` set to
`authority_code`, `wkt2:2019` or `srid`. An omitted CRS represents an
unknown system. A top-level GEOS SRID supplies the field metadata when the
CRS is unspecified. For GeoParquet files, import `toGeoParquet` and
`fromGeoParquet` from `parquet-typescript/arrow` alongside these helpers.

Run `npm run bench:geo -- 20000` to compare converting a point column to
WKB with materializing the whole table. Both paths check the recovered rows.

## Read and write UTF-8 and binary views

String columns follow JavaScript `TextEncoder` semantics. A valid surrogate pair
encodes one Unicode character. Each isolated surrogate becomes U+FFFD
(`EF BF BD` in UTF-8). For exact text round trips, check `value.isWellFormed()`
before creating a vector. Use a binary column to preserve original bytes.

Use `'utf8View'` (PyArrow `string_view`) or `'binaryView'` for Arrow view
columns. Values up to 12 bytes fit inside a 16-byte descriptor. Longer
values can share ranges of one or more payload buffers. Type inference
continues to use `'utf8'` and `'binary'` for ordinary arrays.

```ts
import { tableFromArrays, tableFromIPC, tableToIPC, vectorFromArray } from 'arrow-typescript';

const city = vectorFromArray(['Hanoi', null, 'Ho Chi Minh City'], 'utf8View');
const file = tableToIPC(tableFromArrays({ city, id: Int32Array.of(1, 2, 3) }), 'file');
console.log(tableFromIPC(file).getChild('city')?.type); // utf8View
console.log(tableFromIPC(file, { columns: ['id'] }).numRows); // 3
```

For existing view buffers, pass the descriptors as `data` and the ordered
payload buffers as `dataBuffers` to `vectorFromBuffers`. Slicing shares
storage. Serialization keeps only referenced ranges. Raw IPC layouts expose
`variadicBufferCounts` in schema traversal order, including a zero for each
view column stored entirely inline.

## Work with repeated strings

Plain UTF-8 and Large UTF-8 vectors reuse decoded labels during scans.
Each vector can cache up to 128 strings of 4–64 bytes each. The cache starts
after several reads and releases its entries when the initial scan finds
few repeats. Numeric and Boolean vectors read their typed values and bitmaps
directly through the same `get(i)` API.

`dictionaryFromArray` stores distinct strings once. A `DictionaryVector`
resolves codes on access and caches decoded strings in small dictionaries.
Use `.indices` for the code vector and `.dictionary` for the dictionary values.
`.indicesOf(value)` returns all row positions where `.get()` matches the search
value. A slice compares each referenced code at most once and returns positions
relative to the slice. Binary values match byte for byte, lists and map entries
match in order, and structs match by field name and value. `NaN` matches `NaN`.

```ts
import { dictionaryFromArray, openIPCFile, tableFromArrays, tableToIPC } from 'arrow-typescript';

const city = dictionaryFromArray(['Berlin', null, '東京', 'Berlin']);
console.log([...city.indicesOf('Berlin')]); // [0, 3]
const file = openIPCFile(tableToIPC(tableFromArrays({ city }), 'file'));
console.log(file.readBatch(0).getChild('city')?.get(2)); // 東京
```

`tableToIPC` keeps top-level UTF-8 columns dictionary-encoded when every
batch supplies a dictionary. Pass `{ dictionaryColumns: ['city'] }` to
encode selected UTF-8 fields, or `{ dictionaryColumns: [] }` for plain output.
`writeIPCStream` emits the schema first and uses plain output by default.
Its `dictionaryColumns` option enables incremental dictionaries.

`openIPCFile(bytes)` opens the footer and dictionaries once. Use
`numRecordBatches` and `readBatch(index)` for selective reads from in-memory
file bytes. Each call decodes the requested batch. `tableFromIPC` reads all batches.

## Read selected columns

Pass `columns` to `tableFromIPC`, `openIPCFile`, `openIPCFileAsync`,
`openIPCRangeStream`, `openIPCStream`, `readIPCStream`, or `createIPCMessageReader`
to decode just the top-level fields you need.
The output follows the requested order and keeps field, schema, batch, and
file metadata. Use unique field names from the source schema. Each selected
nested field includes its full subtree.

```ts
import { tableFromArrays, tableFromIPC, tableToIPC } from 'arrow-typescript';

const data = tableFromArrays({ id: Int32Array.of(1, 2), notes: ['a', 'b'], city: ['Rome', 'Berlin'] });
const bytes = tableToIPC(data, 'stream', { compression: 'lz4' });
const result = tableFromIPC(bytes, { columns: ['city', 'id'] });
console.log(result.get(0)); // { city: 'Rome', id: 1 }
console.log(tableFromIPC(bytes, { columns: [] }).numRows); // 2
```

Projection skips decompression, value checks, and dictionary construction for
unused columns. The reader checks message framing, field lengths, and buffer
ranges across the batch. Use the default full read to validate every column.
The encoded body limit applies to the entire message. The decoded byte limit
applies to the buffers read in each record or dictionary batch. For live
streams, `readIPCStream` consumes the entire encoded message and assembles
only the selected buffer ranges as chunks arrive.
Contiguous buffers can share the memory of an input chunk.

## Read an IPC file by byte range

Use `openIPCFileAsync` to load a few columns from a large file on disk or in
object storage. The source supplies its byte size and a `readRange` method.
This example uses a local `Blob` so it runs entirely in memory.

```ts
import { openIPCFileAsync, tableFromArrays, tableToIPC } from 'arrow-typescript';

const first = tableFromArrays({ id: Int32Array.of(1), notes: ['A'] });
const second = tableFromArrays({ id: Int32Array.of(2), notes: ['B'] });
const blob = new Blob([Uint8Array.from(tableToIPC(first.concat(second), 'file'))]);
const file = await openIPCFileAsync({
  size: blob.size,
  async readRange(offset, length) {
    return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
  },
}, { columns: ['id'] });
console.log((await file.readBatch(1)).get(0)); // { id: 2 }
```

Opening reads the magic bytes, trailer, footer, dictionary headers and any
selected dictionaries. `readBatch(i)` reads that batch's header and selected
buffers, combining adjacent ranges. `columns: []` reads row counts from
batch headers alone. A full scan of a small file can be faster with one read
and `openIPCFile` because each remote range adds latency.

This `RangeSource` also works with Avro and Parquet files. Arrow accepts
`readAt(offset, length, signal?)` as well as `readRange`, and you can pass a
`Uint8Array` or `ArrayBuffer` directly. Pass `{ signal }` to
`openIPCFileAsync` to cancel opening and subsequent batch reads. Each
active request receives the signal and queued reads stop when it aborts.

By default, up to four range requests can run at once. The limit is shared
across all `readBatch` calls on the same open file. Separated column ranges
can overlap in time while the output keeps the requested column order.
Use `{ columns: ['id'], maxConcurrentReads: 1 }` for a serial source.
Set `maxConcurrentReads` to a positive safe integer. On a storage error,
the reader drains active requests for that batch while other batches continue.
If you cancel during that wait, the reader returns your signal’s abort reason.

Return exactly `length` bytes as a Uint8Array or a promise for one. For HTTP
the inclusive end offset is `offset + length - 1`. Pin all requests to one
file version and keep returned bytes immutable. The reader may issue concurrent
requests and retain views of the returned bytes. You own the source and can
close it after all reads finish.

## Read a stored IPC stream by byte range

Use `openIPCRangeStream` with the same stable source as `openIPCFileAsync`.
Opening reads the schema. `sourceSchema` describes every field, and `schema`
describes the projected batches. Each step through `batches` follows the
next message headers in order, applies dictionary updates and fetches the
selected buffers. Use `columns: []` for a header-only row count.

```ts
import { openIPCRangeStream, tableFromArrays, tableToIPC } from 'arrow-typescript';

const bytes = tableToIPC(tableFromArrays({ id: Int32Array.of(1, 2), notes: ['a', 'b'] }));
const source = {
  size: bytes.length,
  readRange: (offset: number, length: number) => bytes.subarray(offset, offset + length),
};
const stream = await openIPCRangeStream(source, { columns: [], maxProjectedBytes: 0 });
console.log(stream.sourceSchema.fields.map(field => field.name)); // ['id', 'notes']
let rows = 0;
for await (const batch of stream.batches) rows += batch.numRows;
console.log(rows); // 2

const ids = await openIPCRangeStream(source, { columns: ['id'] });
for await (const batch of ids.batches) console.log(batch.get(0)); // { id: 1 }
```

Exhaust `batches` to check framing through the end of the stored stream. Set
`requireEndMarker: true` to require an explicit end marker. Call `close()`
to stop early, or pass a `signal` to cancel pending reads. You own the source.

Both range readers accept `maxProjectedBytes` to cap encoded body bytes
fetched per record or dictionary batch, including alignment padding between
combined buffers. They check the total before issuing body requests. The
default is `maxBodyBytes`, which limits the full encoded body declared in
each header. `maxMetadataBytes` limits each header or footer separately,
and `maxDecodedBytes` limits the sum of decoded buffer sizes per batch.

## Stream record batches

`tableToIPC(table)` produces an IPC stream by default. `tableFromIPC` accepts
a complete stream or file as a Uint8Array or ArrayBuffer. For incremental
processing, pass any synchronous or asynchronous iterable of byte chunks to
`readIPCStream`. A producer can refill its buffer on each iterator step.
The reader copies selected bytes before the next step. For a plain array of
chunks, the reader can share contiguous ranges directly. Keep the array’s
bytes stable while using the returned batches. The writer takes an explicit
schema so it can also emit a schema-only stream.

```ts
import { readIPCStream, tableFromRows, writeIPCStream } from 'arrow-typescript';

const table = tableFromRows([{ id: 1n }, { id: 2n }]);
const chunks = writeIPCStream(table.schema, table.batches);
for await (const batch of readIPCStream(chunks)) {
  console.log(batch.numRows); // 2
}
```

### Verify a finite transfer

Use `openIPCStream` to inspect a projected schema immediately, including for a
schema-only stream. Iteration checks the entire transport through EOF. Save a
checkpoint after the loop completes so the final transport read also succeeds.

```ts
import { openIPCStream } from 'arrow-typescript';

const stream = await openIPCStream(chunks, {
  columns: ['id'],
  requireEndMarker: true,
});
try {
  console.log(stream.schema.fields);
  for await (const batch of stream.batches) console.log(batch.numRows);
} finally {
  await stream.close();
}
```

The default accepts physical EOF at a frame boundary. Set `requireEndMarker`
when the writer always emits an explicit end marker. The reader keeps selected
data stable as the producer reuses its buffers. Pass `signal` for cancellation.
Use `close()` after schema inspection to release the source early. For a live
channel that stays open after the marker, use `readIPCStream`. Both APIs accept
`signal` and `requireEndMarker`. Live reads stop at the first marker, and
`requireEndMarker: true` reports a transport that ends before it arrives.

## Read Iceberg scans

Pass the byte chunks from `iceberg-typescript`'s `scanArrowIPC(table, options)`
directly to `readIPCStream`. Each batch exposes the same logical values for
dictionary and plain UTF-8 encodings. The separate `scanArrow` API returns
Apache Arrow JS record batches.

For an existing packed column, `vectorFromUtf8({ valueOffsets, data, nullBitmap,
length, nullCount })` validates the offsets and null count and shares the input
buffers. Supply `Int32Array` offsets and a `Uint8Array` payload. The bitmap,
length and null count are optional.

## Compression and metadata

Use LZ4 or Zstandard for files and streams. Readers detect compression per
batch. LZ4 runs in TypeScript. Zstandard defaults to the Node.js codec.
The default writer produces uncompressed IPC.

```ts
import { tableFromArrays, tableFromIPC, tableToIPC } from 'arrow-typescript';

const readings = tableFromArrays({ station: new Int32Array(80000).fill(42) });
const file = tableToIPC(readings, 'file', { compression: 'lz4' });
const result = tableFromIPC(file, { maxDecodedBytes: 1024 * 1024 });
console.log(result.numRows); // 80000
```

`writeIPCStream(schema, batches, { compression: 'zstd' })` compresses each
batch as it arrives. Both readers accept `maxMetadataBytes` (64 MiB by
default per header or footer), `maxBodyBytes` (2 GiB per encoded batch), and
`maxDecodedBytes` (2 GiB across the decoded buffers in each batch). Choose
limits to match your workload. The frozen `defaultIPCReadLimits` object
exposes these defaults. Limits accept nonnegative safe integers, including
zero, and allow exactly the configured number of bytes.

Use `isIPCReadLimitError(error)` to identify a budget failure, or pass option
names to narrow it, such as `isIPCReadLimitError(error, 'maxDecodedBytes')`.
The error extends `RangeError`. Its `limitName` and `resource` name the option, `actual` is
the first known byte count over `limit`, and `unit` is `'bytes'`. Range
readers also report `maxProjectedBytes` for selected encoded data and padding.

Access custom metadata on `table.schema.metadata`, each field’s `metadata`,
`batch.metadata`, and `table.fileMetadata` for file footers. A record batch
takes metadata as its fourth argument, after the row count. A table takes
file metadata as its third argument.

### Use Zstandard in a browser or Worker

Pass a synchronous decoder in `zstd`. For example, install `fzstd` in your app
and use it to read compressed Arrow IPC files from PyArrow.

```ts
import { decompress } from 'fzstd';
import { tableFromIPC, type ZstdCodec } from 'arrow-typescript';

const zstd: Pick<ZstdCodec, 'decompress'> = {
  decompress(data, size) {
    return decompress(data, new Uint8Array(size));
  },
};
const bytes = await (await fetch('/events.arrow')).arrayBuffer();
const events = tableFromIPC(bytes, { zstd, columns: ['id'] });
```

The reader checks the declared size against `maxDecodedBytes` before calling
the decoder. Return exactly that many bytes. Each result is copied so the
decoder can reuse its workspace.

To write data, pass `{ compression: 'zstd', zstd: { compress } }` with a
function that returns one compressed frame as a `Uint8Array`. Initialize
WebAssembly codecs before opening the reader or writer. Each file, stream
or message session uses its own options.

## Format support

The implementation follows the [Arrow columnar format](https://arrow.apache.org/docs/format/Columnar.html).
It writes little-endian V5 IPC, reads V4 and V5 metadata, and
reads dictionary batches and deltas as lazy vectors. Files use
the footer block index. Schema and field metadata use string keys and values.
Field names are unique within each schema or struct. Each batch supports up to
2³¹ − 1 rows. Lists, strings, and binary values support 32-bit and 64-bit
offsets through their regular and large variants.

| Arrow type | JavaScript value |
| --- | --- |
| Null, Boolean | null, boolean |
| Int8/16/32, UInt8/16/32, Float16/32/64 | number |
| Int64, UInt64 | bigint |
| Utf8, LargeUtf8, Utf8View | string |
| Binary, LargeBinary, BinaryView, fixed-size binary | Uint8Array |
| Decimal32/64/128/256 | unscaled bigint with precision and scale in the schema |
| Date32, Date64 | number of days, bigint milliseconds since epoch |
| Time, Timestamp, Duration | number for Time32, bigint for 64-bit counts in the declared unit |
| `interval('yearMonth')` | total months as a number |
| `interval('dayTime')` | `{ days: number, milliseconds: number }` |
| `interval('monthDayNano')` | `{ months: number, days: number, nanoseconds: bigint }` |
| List, LargeList, FixedSizeList, Struct | nested arrays and plain objects |
| ListView, LargeListView | arrays that can share child elements and appear in any order |
| RunEndEncoded | the value of the run containing the requested row |
| Map | ordered key-value pairs, preserving duplicate keys |
| DenseUnion, SparseUnion | active child value, with physical tags available through `unionEntry` |

Use `union('denseUnion', [field('n', 'int32', false), field('s', 'utf8')], [3, 7])`
with input values like `{ typeId: 7, value: 'Berlin' }`. Both union layouts
retain their type IDs through IPC. Readers accept the extra validity
buffer slot in V4 unions with zero top-level nulls. The active child controls
nullability. Here, tag `3` requires an integer and tag `7` accepts either text
or a null such as `{ typeId: 7, value: null }`.

When every arm is required, `tableToIPC` keeps missing rows in the indices of
a top-level union dictionary. Slices carry just the referenced entries.
For plain IPC and nested union dictionaries with missing rows, include a
nullable arm to represent a visible null. Null parents and inactive arms can
keep padding in their children.

Specify time and duration as `{ kind: 'time', unit: 'ms' }` or
`{ kind: 'duration', unit: 'us' }`. Units are `s`, `ms`, `us` and `ns`.

Use an explicit interval type to keep calendar components independent.
Months, days and milliseconds use signed 32-bit integers. Nanoseconds use
signed 64-bit integers. Each component keeps its own sign through IPC.

```ts
import { interval, vectorFromArray } from 'arrow-typescript';

const offsets = vectorFromArray([
  { months: 1, days: -2, nanoseconds: 500n },
  null,
], interval('monthDayNano'));
console.log(offsets.get(0)?.nanoseconds); // 500n
```

Use `{ kind: 'fixedSizeBinary', byteWidth: 16 }` for fixed-width bytes.
Use `struct([field('x', 'int32')])` for a nested record. When you pass the
struct to `vectorFromArray`, TypeScript infers the field names and values.
For example, the `x` field on a present record has type `number | null`.
If the field name is a choice such as `'x' | 'y'`, check which key is present
before using its value.
Use `field('id', 'int32', false)` to require an ID on every present record.
Record batches and IPC readers check required values along the selected paths
and report the field name, such as `customer.id`. A null parent can keep
padding in its children. List views, unions, dictionaries and slices check
the values their rows actually reference.
Use `largeList('utf8')`, `fixedSizeList('float32', 3)`, and
`mapType('utf8', 'int32')` for nested columns. Map input accepts a JavaScript
Map or an array of key-value pairs. Large byte columns use `'largeUtf8'` and
`'largeBinary'`.

## List views and repeated values

Use `listView('int32')` or `largeListView('int32')` to store a separate
offset and size for each list. `vectorFromBuffers` accepts `valueOffsets`
and `valueSizes` as two Int32Array or two BigInt64Array buffers, plus one
child vector. `listViewRange(i)` returns the physical `{ start, size }`.
Slices keep overlapping ranges shared when written to IPC.

Use `runEndEncoded('int32', 'utf8')` to represent consecutive equal strings
with one entry per run. Choose `int16`, `int32` or `int64` for the exclusive
end positions. The `int16` layout holds up to 32,767 rows per batch.
Arrow stores null runs in the values child and gives the parent a
`nullCount` of zero. Use `get(i)` or `isValid(i)` for individual rows.

```ts
import { runEndEncoded, vectorFromArray } from 'arrow-typescript';

const status = vectorFromArray(['open', 'open', null, 'done'], runEndEncoded('int32', 'utf8'));
console.log(status.children[0].toArray()); // [2, 3, 4]
console.log(status.get(1)); // open
console.log(status.isValid(2)); // false
```

## Development

- `npm run build` transforms the TypeScript source with Node’s built-in
  `stripTypeScriptTypes` and copies the checked-in declarations into `dist`.
- `npm test` builds and runs the offline suite, including independent IPC
  fixtures from Apache Arrow JS 21.2.0, PyArrow 25.0.1 and PyArrow 27.0.0.
- `npm run test:package` uses an empty npm cache to build, test, pack, install
  and run the examples offline. `npm pack` creates an installable tarball.

Additional checks use separately installed tools. Set `TSC` to a TypeScript
5.9+ compiler executable for `npm run types:check`. Run `npm run types:update`
after changing the public API. Set `ARROW_JS` to the Apache Arrow JS ESM
entry point for `npm run test:arrow-js`, or `PYTHON` to a Python interpreter
with PyArrow for `npm run test:pyarrow`. Both interoperability checks read
and write Arrow files and streams.

See the [benchmark guide](https://github.com/Lakehouse-Typescript/arrow-typescript/blob/main/benchmarks/README.md)
for reproducible comparisons with Apache Arrow JS and the
[60 weighted workflows](https://github.com/Lakehouse-Typescript/arrow-typescript/blob/main/benchmarks/WORKFLOWS.md)
for performance priorities.

### Measure projected reads

Use a source that records each offset and length. The range tests check which
buffers a projection fetches, how adjacent reads combine and how many
requests run at once across batches.

```sh
npm run build
node --test test/range-file.test.mjs test/range-stream.test.mjs
```

Licensed under Apache-2.0.

## Buffer and transport APIs

`vectorFromBuffers('int32', { length: 2, data: Int32Array.of(4, 8) })`
wraps typed data directly. Nested columns accept `children`, variable-length
columns accept `valueOffsets`, and `nullBitmap` marks valid rows with set bits.
The vector keeps its own list of child references, so a builder can reuse the
`children` array. The caller owns the buffers and keeps them stable for the
vector's lifetime.
A buffer may have spare capacity. IPC writers trim it to the column length,
clear unused bitmap bits and rebase nonzero offsets. A list or map can
reference a subrange of its child, including a sliced map entry struct.
These operations leave the input views unchanged.

For Flight and other framed transports, send the `schema` message from
`createIPCMessageWriter(schema)` first, then each message from `write(batch)`.
Pass each header and body to the same `createIPCMessageReader().read(header, body)`
instance. Each `write(batch)` prepares one batch before its first message.
An encoding error leaves the writer ready to retry. Send messages in yield
order, as each yielded dictionary becomes part of the stream. After an early
break, start a fresh write using the same writer and reader. Schema and
dictionary messages update reader state. Record messages return a batch.
`inspectIPCBatches(bytes)` exposes the schema, nodes, encoded
buffer ranges and compression for dictionary-free streams and files so a
storage reader can use its own codecs.
