import { dictionaryWriters } from './ipc-dictionary.js';
import { validatePlainUnions } from './required.js';
import { isByteView } from './buffers/byte-view.js';
import { compress } from './buffers/compression.js';
import { maxNestingDepth, type Compression, type IPCWriteOptions } from './ipc-options.js';
import { byte, encode, int, long, references, short, string, structs, table } from './ipc-encode.js';
import { equal, intervalUnits, units, type DataType, type Field, type Metadata, type Schema } from './schema.js';
import { RecordBatch, Table } from './table.js';
import type { Vector } from './vector.js';

type Dictionaries = ReturnType<typeof dictionaryWriters>;
export const magic = new TextEncoder().encode('ARROW1');
const eos = Uint8Array.of(255, 255, 255, 255, 0, 0, 0, 0);
const align = (n: number) => Math.ceil(n / 8) * 8;

function join(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(chunks.reduce((n, chunk) => n + chunk.length, 0));
  let pos = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, pos);
    pos += chunk.length;
  }
  return bytes;
}

function metadata(values: Metadata) {
  const entries = Object.entries(values);
  return entries.length ? references(entries.map(([key, value]) => table(string(key), string(value)))) : undefined;
}

// The order of each table's arguments follows the slots in Apache Arrow format/Schema.fbs.
function encodeType(type: DataType): [number, ReturnType<typeof table>] {
  if (typeof type === 'string') {
    switch (type) {
      case 'null': return [1, table()];
      case 'float16': return [3, table(short(0))];
      case 'float32': case 'float64': return [3, table(short(type === 'float32' ? 1 : 2))];
      case 'largeBinary': return [19, table()];
      case 'largeUtf8': return [20, table()];
      case 'binaryView': return [23, table()];
      case 'utf8View': return [24, table()];
      case 'binary': return [4, table()];
      case 'utf8': return [5, table()];
      case 'bool': return [6, table()];
      case 'date32': case 'date64': return [8, table(short(type === 'date32' ? 0 : 1))];
      default: return [2, table(int(Number(type.replace(/^u?int/, ''))), byte(+type.startsWith('int')))];
    }
  }
  switch (type.kind) {
    case 'decimal': return [7, table(int(type.precision), int(type.scale), int(type.bitWidth))];
    case 'time': return [9, table(short(units.indexOf(type.unit)), int(['s', 'ms'].includes(type.unit) ? 32 : 64))];
    case 'timestamp':
      return [10, table(short(units.indexOf(type.unit)), type.timezone === undefined ? undefined : string(type.timezone))];
    case 'interval': return [11, table(short(intervalUnits.indexOf(type.unit)))];
    case 'list': return [12, table()];
    case 'largeList': return [21, table()];
    case 'runEndEncoded': return [22, table()];
    case 'listView': return [25, table()];
    case 'largeListView': return [26, table()];
    case 'fixedSizeList': return [16, table(int(type.size))];
    case 'map': return [17, table(byte(+type.keysSorted))];
    case 'struct': return [13, table()];
    case 'denseUnion': case 'sparseUnion':
      return [14, table(short(type.kind === 'denseUnion' ? 1 : 0),
        structs(type.typeIds, 4, (view, pos, id) => view.setInt32(pos, id, true)))];
    case 'fixedSizeBinary': return [15, table(int(type.byteWidth))];
    case 'duration': return [18, table(short(units.indexOf(type.unit)))];
  }
}

function encodeField(f: Field, depth: number, dictionaryId?: number, indexType = 'int32'): ReturnType<typeof table> {
  if (depth >= maxNestingDepth) throw new RangeError('Invalid Arrow IPC: schema nesting limit');
  const type = f.type;
  const [id, value] = encodeType(type);
  const children = typeof type === 'string' ? [] :
    'child' in type ? [type.child] : 'fields' in type ? type.fields : [];
  const dictionary = dictionaryId === undefined ? undefined : table(long(dictionaryId),
    table(int(Number(indexType.replace(/^u?int/, ''))), byte(+indexType.startsWith('int'))));
  return table(string(f.name), byte(+f.nullable), byte(id), value, dictionary,
    references(children.map(child => encodeField(child, depth + 1))), metadata(f.metadata));
}

function encodeSchema(s: Schema, writers: Dictionaries, compression?: Compression) {
  if (compression !== undefined && compression !== 'lz4' && compression !== 'zstd') throw new TypeError('Invalid IPC compression');
  const features = compression ? structs([2n], 8, (data, pos, feature) => data.setBigInt64(pos, feature, true)) : undefined;
  return table(undefined, references(s.fields.map((f, i) => encodeField(f, 0, writers.has(i) ? i : undefined, writers.get(i)?.indexType))), metadata(s.metadata), features);
}

function frame(kind: number, header: ReturnType<typeof table>, size: number, custom: Metadata = {}): Uint8Array {
  const data = encode(table(short(4), byte(kind), header, long(size), metadata(custom))); // MetadataVersion.V5
  const bytes = new Uint8Array(8 + data.length);
  bytes.set(eos);
  new DataView(bytes.buffer).setInt32(4, data.length, true);
  bytes.set(data, 8);
  return bytes;
}

function schemaFrame(s: Schema, writers: Dictionaries, compression?: Compression) {
  return frame(1, encodeSchema(s, writers, compression), 0);
}

type Pair = [number, number];
function pairs(items: Pair[]) {
  return structs(items, 16, (view, pos, [first, second]) => {
    view.setBigInt64(pos, BigInt(first), true);
    view.setBigInt64(pos + 8, BigInt(second), true);
  });
}

function encodeBatch(columns: readonly Vector[], rows: number, custom: Metadata, compression?: Compression,
  zstd?: IPCWriteOptions['zstd'], dictionary?: { id: number; delta: boolean; publish: (() => void) | undefined }) {
  const nodes: Pair[] = [], buffers: Pair[] = [];
  const variadic: number[] = [];
  const chunks: Uint8Array[] = [];
  let size = 0;
  function visit(input: Vector) {
    const vector = input.compact();
    nodes.push([vector.length, vector.nullCount]);
    if (isByteView(vector.type)) variadic.push(vector.buffers.length - 2);
    for (const buffer of vector.buffers) {
      const bytes = compression ? compress(buffer, compression, zstd) : buffer;
      buffers.push([size, bytes.length]);
      if (bytes.length) chunks.push(bytes);
      const padded = align(bytes.length);
      if (padded !== bytes.length) chunks.push(new Uint8Array(padded - bytes.length));
      size += padded;
    }
    vector.children.forEach(visit);
  }
  for (const column of columns) {
    validatePlainUnions(column);
    visit(column);
  }
  const codec = compression ? table(byte(compression === 'lz4' ? 0 : 1)) : undefined;
  const record = variadic.length
    ? table(long(rows), pairs(nodes), pairs(buffers), codec,
      structs(variadic, 8, (view, pos, count) => view.setBigInt64(pos, BigInt(count), true)))
    : table(long(rows), pairs(nodes), pairs(buffers), codec);
  const header = dictionary
    ? frame(2, table(long(dictionary.id), record, byte(+dictionary.delta)), size)
    : frame(3, record, size, custom);
  return { header, chunks, size, dictionary: !!dictionary, publish: dictionary?.publish };
}

function* messages(batch: RecordBatch, writers: Dictionaries, compression?: Compression,
  zstd?: IPCWriteOptions['zstd'], stage = false) {
  if (!writers.size) {
    yield encodeBatch(batch.columns, batch.numRows, batch.metadata, compression, zstd);
    return;
  }
  const columns = batch.columns.slice();
  for (const [id, writer] of writers) {
    const { indices, values, delta, publish } = writer.encode(columns[id]!, stage);
    if (values) yield encodeBatch([values], values.length, {}, compression, zstd, { id, delta, publish });
    columns[id] = indices;
  }
  yield encodeBatch(columns, batch.numRows, batch.metadata, compression, zstd);
}

interface Block { offset: number; header: number; body: number }
function blockList(blocks: Block[]) {
  return structs(blocks, 24, (view, pos, block) => {
    view.setBigInt64(pos, BigInt(block.offset), true);
    view.setInt32(pos + 8, block.header, true);
    view.setBigInt64(pos + 16, BigInt(block.body), true);
  });
}

function footer(s: Schema, writers: Dictionaries, dicts: Block[], records: Block[],
  compression: Compression | undefined, custom: Metadata): Uint8Array {
  return encode(table(short(4), encodeSchema(s, writers, compression),
    dicts.length ? blockList(dicts) : undefined, blockList(records), metadata(custom)));
}

export function tableToIPC(table: Table | RecordBatch, format: 'stream' | 'file' = 'stream',
  { compression, dictionaryColumns, zstd }: IPCWriteOptions = {}): Uint8Array<ArrayBuffer> {
  if (format !== 'stream' && format !== 'file') throw new TypeError('Unknown IPC format');
  const chunks: Uint8Array[] = [];
  const blocks: Block[] = [], dicts: Block[] = [];
  const batches = table instanceof Table ? table.batches : [table];
  const writers = dictionaryWriters(table.schema, dictionaryColumns, batches);
  if (format === 'file') chunks.push(magic, new Uint8Array(2));
  const header = schemaFrame(table.schema, writers, compression);
  chunks.push(header);
  let offset = (format === 'file' ? 8 : 0) + header.length;
  for (const batch of batches) for (const encoded of messages(batch, writers, compression, zstd)) {
    chunks.push(encoded.header);
    for (const chunk of encoded.chunks) chunks.push(chunk);
    (encoded.dictionary ? dicts : blocks).push({ offset, header: encoded.header.length, body: encoded.size });
    offset += encoded.header.length + encoded.size;
  }
  chunks.push(eos);
  if (format === 'file') {
    const bytes = footer(table.schema, writers, dicts, blocks, compression, table instanceof Table ? table.fileMetadata : {});
    const length = new Uint8Array(4);
    new DataView(length.buffer).setInt32(0, bytes.length, true);
    chunks.push(bytes, length, magic);
  }
  return join(chunks);
}

export async function* writeIPCStream(
  schema: Schema, batches: Iterable<RecordBatch> | AsyncIterable<RecordBatch>, { compression, dictionaryColumns, zstd }: IPCWriteOptions = {},
): AsyncGenerator<Uint8Array> {
  const writers = dictionaryWriters(schema, dictionaryColumns);
  yield schemaFrame(schema, writers, compression);
  for await (const batch of batches) {
    if (!equal(schema, batch.schema)) throw new TypeError('Record batch schema mismatch');
    for (const encoded of messages(batch, writers, compression, zstd)) {
      yield encoded.header;
      yield* encoded.chunks;
    }
  }
  yield eos.slice();
}

/** A transport message. The header excludes the stream length prefix. */
export interface IPCMessage {
  readonly header: Uint8Array;
  readonly body: Uint8Array;
}

/** One encoder per stream, retaining dictionary state between record batches. */
export function createIPCMessageWriter(
  schema: Schema, { compression, dictionaryColumns, zstd }: IPCWriteOptions = {},
) {
  const writers = dictionaryWriters(schema, dictionaryColumns);
  const header = schemaFrame(schema, writers, compression).subarray(8);
  let revision = 0;
  return {
    schema: { header, body: new Uint8Array(0) } as IPCMessage,
    *write(batch: RecordBatch): Generator<IPCMessage, void, unknown> {
      if (!equal(schema, batch.schema)) throw new TypeError('Record batch schema mismatch');
      // Finish encoding before the first yield so a failed write is retryable
      // even when the caller collects the whole generator into an array.
      let expected = revision;
      const staged = Array.from(messages(batch, writers, compression, zstd, true), encoded => ({
        message: { header: encoded.header.subarray(8), body: join(encoded.chunks) },
        publish: encoded.publish,
      }));
      for (const { message, publish } of staged) {
        if (publish) {
          if (revision !== expected) throw new Error('Interleaved IPC dictionary write. Retry the batch in order.');
          publish();
          expected = ++revision;
        }
        yield message;
      }
    },
  };
}
