import { compress } from './compression.js';
import type { Compression, IPCWriteOptions } from './ipc-options.js';
import { byte, encode, int, long, references, short, string, structs, table } from './ipc-encode.js';
import { equal, units, type DataType, type Field, type Metadata, type Schema } from './schema.js';
import { RecordBatch, Table } from './table.js';
import type { Vector } from './vector.js';

export const magic = new TextEncoder().encode('ARROW1');
const eos = Uint8Array.of(255, 255, 255, 255, 0, 0, 0, 0);
const align = (n: number) => Math.ceil(n / 8) * 8;

function join(chunks: readonly Uint8Array[]): Uint8Array {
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
    case 'list': return [12, table()];
    case 'largeList': return [21, table()];
    case 'fixedSizeList': return [16, table(int(type.size))];
    case 'map': return [17, table(byte(+type.keysSorted))];
    case 'struct': return [13, table()];
    case 'fixedSizeBinary': return [15, table(int(type.byteWidth))];
    case 'duration': return [18, table(short(units.indexOf(type.unit)))];
  }
}

function encodeField(f: Field): ReturnType<typeof table> {
  const type = f.type;
  const [id, value] = encodeType(type);
  const children = typeof type === 'string' ? [] :
    'child' in type ? [type.child] : type.kind === 'struct' ? type.fields : [];
  return table(string(f.name), byte(+f.nullable), byte(id), value, undefined,
    references(children.map(encodeField)), metadata(f.metadata));
}

function encodeSchema(s: Schema, compression?: Compression) {
  if (compression !== undefined && compression !== 'lz4' && compression !== 'zstd') throw new TypeError('Invalid IPC compression');
  const features = compression ? structs([2n], 8, (data, pos, feature) => data.setBigInt64(pos, feature, true)) : undefined;
  return table(undefined, references(s.fields.map(encodeField)), metadata(s.metadata), features);
}

function frame(kind: number, header: ReturnType<typeof table>, size: number, custom: Metadata = {}): Uint8Array {
  const data = encode(table(short(4), byte(kind), header, long(size), metadata(custom))); // MetadataVersion.V5
  const bytes = new Uint8Array(8 + data.length);
  bytes.set(eos);
  new DataView(bytes.buffer).setInt32(4, data.length, true);
  bytes.set(data, 8);
  return bytes;
}

function schemaFrame(s: Schema, compression?: Compression) {
  return frame(1, encodeSchema(s, compression), 0);
}

type Pair = [number, number];
function pairs(items: Pair[]) {
  return structs(items, 16, (view, pos, [first, second]) => {
    view.setBigInt64(pos, BigInt(first), true);
    view.setBigInt64(pos + 8, BigInt(second), true);
  });
}

function encodeBatch(batch: RecordBatch, compression?: Compression) {
  const nodes: Pair[] = [], buffers: Pair[] = [];
  const chunks: Uint8Array[] = [];
  let size = 0;
  function visit(input: Vector) {
    const vector = input.compact();
    nodes.push([vector.length, vector.nullCount]);
    for (const buffer of vector.buffers) {
      const bytes = compression ? compress(buffer, compression) : buffer;
      buffers.push([size, bytes.length]);
      if (bytes.length) chunks.push(bytes);
      const padded = align(bytes.length);
      if (padded !== bytes.length) chunks.push(new Uint8Array(padded - bytes.length));
      size += padded;
    }
    vector.children.forEach(visit);
  }
  batch.columns.forEach(visit);
  const codec = compression ? table(byte(compression === 'lz4' ? 0 : 1)) : undefined;
  const record = table(long(batch.numRows), pairs(nodes), pairs(buffers), codec);
  return { header: frame(3, record, size, batch.metadata), chunks, size };
}

interface Block { offset: number; header: number; body: number }
function footer(s: Schema, blocks: Block[], compression: Compression | undefined, custom: Metadata): Uint8Array {
  const records = structs(blocks, 24, (view, pos, block) => {
    view.setBigInt64(pos, BigInt(block.offset), true);
    view.setInt32(pos + 8, block.header, true);
    view.setBigInt64(pos + 16, BigInt(block.body), true);
  });
  return encode(table(short(4), encodeSchema(s, compression), undefined, records, metadata(custom)));
}

export function tableToIPC(table: Table | RecordBatch, format: 'stream' | 'file' = 'stream',
  { compression }: IPCWriteOptions = {}): Uint8Array {
  if (format !== 'stream' && format !== 'file') throw new TypeError('Unknown IPC format');
  const chunks: Uint8Array[] = [];
  const blocks: Block[] = [];
  if (format === 'file') chunks.push(magic, new Uint8Array(2));
  const header = schemaFrame(table.schema, compression);
  chunks.push(header);
  let offset = (format === 'file' ? 8 : 0) + header.length;
  for (const batch of table instanceof Table ? table.batches : [table]) {
    const encoded = encodeBatch(batch, compression);
    chunks.push(encoded.header);
    for (const chunk of encoded.chunks) chunks.push(chunk);
    blocks.push({ offset, header: encoded.header.length, body: encoded.size });
    offset += encoded.header.length + encoded.size;
  }
  chunks.push(eos);
  if (format === 'file') {
    const bytes = footer(table.schema, blocks, compression, table instanceof Table ? table.fileMetadata : {});
    const length = new Uint8Array(4);
    new DataView(length.buffer).setInt32(0, bytes.length, true);
    chunks.push(bytes, length, magic);
  }
  return join(chunks);
}

export async function* writeIPCStream(
  schema: Schema, batches: Iterable<RecordBatch> | AsyncIterable<RecordBatch>, { compression }: IPCWriteOptions = {},
): AsyncGenerator<Uint8Array> {
  yield schemaFrame(schema, compression);
  for await (const batch of batches) {
    if (!equal(schema, batch.schema)) throw new TypeError('Record batch schema mismatch');
    const encoded = encodeBatch(batch, compression);
    yield encoded.header;
    yield* encoded.chunks;
  }
  yield eos.slice();
}
