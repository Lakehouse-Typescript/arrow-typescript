import { ChunkedVector } from './chunked.js';
import { countValid } from './bitmap.js';
import { DictionaryVector } from './dictionary.js';
import { decompress } from './compression.js';
import type { Compression } from './ipc-options.js';
import { check, decodeSchema, size, view, type Meta } from './ipc-metadata.js';
import { equal, field, numericArrays, offsetWidth, physical, schema, type Field, type Metadata, type Schema } from './schema.js';
import { RecordBatch } from './table.js';
import { Vector, vectorFromArray } from './vector.js';

type SchemaInfo = ReturnType<typeof decodeSchema>;

function readCount(value: bigint) {
  check(value >= 0n && value <= 0x7fffffffn, 'record count outside int32 range');
  return Number(value);
}

export class BatchReader {
  private readonly values = new Map<bigint, Vector>();
  private readonly levels = new Map<bigint, (Vector | undefined)[]>();
  readonly schema: Schema;

  private readonly info: SchemaInfo;
  private readonly maxDecodedBytes: number;

  constructor(info: SchemaInfo, maxDecodedBytes: number) {
    this.info = info;
    this.maxDecodedBytes = maxDecodedBytes;
    this.schema = info.schema;
  }

  dictionary(header: Meta, body: Uint8Array) {
    const id = header.long(0);
    const entries = [...this.info.dictionaries.values()].filter(d => d.id === id);
    const entry = entries[0];
    check(entry && entries.every(d => equal(d.type, entry.type)), 'unknown or conflicting dictionary');
    const s = schema([field('values', entry.type)]);
    const values = this.batch(header.table(1), body, {}, s).columns[0]!;
    if (header.byte(2)) {
      const previous = this.values.get(id);
      check(previous, 'dictionary delta without base');
      if (!values.length) return;
      // Merge like a binary counter. Each batch keeps its original dictionary
      // snapshot, and successive deltas share buffers with all earlier ones.
      const levels = this.levels.get(id) ?? [previous];
      let carry = values;
      let i = 0;
      while (levels[i]) {
        carry = new ChunkedVector(entry.type, [levels[i]!, carry]);
        levels[i++] = undefined;
      }
      levels[i] = carry;
      this.levels.set(id, levels);
      const parts = levels.filter((v): v is Vector => !!v).reverse();
      this.values.set(id, parts.length === 1 ? parts[0]! : new ChunkedVector(entry.type, parts));
    } else {
      this.levels.delete(id);
      this.values.set(id, values);
    }
  }

  batch(header: Meta, body: Uint8Array, metadata: Metadata, s = this.schema): RecordBatch {
    let compression: Compression | undefined;
    if (header.slot(3)) {
      const codec = header.table(3);
      check(codec.byte(1) === 0 && codec.byte(0) <= 1, 'unsupported compression method or codec');
      compression = codec.byte(0) ? 'zstd' : 'lz4';
    }
    let remaining = this.maxDecodedBytes;
    const rows = readCount(header.long(0));
    const nodes = header.vector(1, 16), buffers = header.vector(2, 16);
    let node = 0, buffer = 0;
    function nextBuffer(minimum: number): Uint8Array {
      check(buffer < buffers.length, 'missing buffer');
      const p = buffers.start + (buffer++) * 16;
      const offset = size(header.data.getBigInt64(p, true));
      const length = size(header.data.getBigInt64(p + 8, true));
      check(offset + length <= body.length, 'buffer bounds');
      const source = body.subarray(offset, offset + length);
      const decoded = compression ? decompress(source, compression, remaining) : source;
      check(decoded.length >= minimum, 'buffer bounds');
      remaining -= decoded.length;
      check(remaining >= 0, 'decoded buffer limit');
      return decoded;
    }
    const read = (f: Field, expected?: number): Vector => {
      check(node < nodes.length, 'missing field node');
      const p = nodes.start + (node++) * 16;
      const length = readCount(header.data.getBigInt64(p, true));
      const nullCount = readCount(header.data.getBigInt64(p + 8, true));
      check(expected === undefined || length === expected, 'field length mismatch');
      check(nullCount <= length, 'null count exceeds length');
      const dictionary = this.info.dictionaries.get(f);
      const type = dictionary?.indices ?? f.type;
      const data: Uint8Array[] = [];
      const children: Vector[] = [];
      if (type === 'null') {
        check(nullCount === length, 'null vector count');
      } else if (typeof type === 'object' && 'typeIds' in type) {
        check(!nullCount, 'union validity');
        const ids = nextBuffer(length);
        data.push(ids);
        const dense = type.kind === 'denseUnion';
        if (dense) data.push(nextBuffer(length * 4));
        const offsets = dense ? view(data[1]!) : undefined;
        for (const child of type.fields) children.push(read(child, dense ? undefined : length));
        for (let i = 0; i < length; ++i) {
          const child = children[type.typeIds.indexOf(ids[i]!)];
          const pos = offsets ? offsets.getInt32(i * 4, true) : i;
          check(child && pos >= 0 && pos < child.length, 'invalid union child or offset');
        }
      } else {
        const bitmapSize = Math.ceil(length / 8);
        const validity = nextBuffer(nullCount ? bitmapSize : 0);
        if (validity.length) {
          check(validity.length >= bitmapSize, 'short validity bitmap');
          check(length - countValid(validity, 0, length) === nullCount, 'inconsistent validity bitmap');
        }
        data.push(validity);
        const numeric = physical(type);
        if (numeric) data.push(nextBuffer(length * numericArrays[numeric].BYTES_PER_ELEMENT));
        else if (type === 'float16') data.push(nextBuffer(length * 2));
        else if (type === 'bool') data.push(nextBuffer(bitmapSize));
        else if (offsetWidth(type)) {
          const width = offsetWidth(type);
          const offsets = nextBuffer(length ? width * (length + 1) : 0);
          const bytes = !length && !offsets.length ? new Uint8Array(width) : offsets;
          data.push(bytes);
          const positions = view(bytes);
          let last = 0;
          if (width === 4) {
            for (let i = 0; i <= length; i++) {
              const current = positions.getInt32(i * 4, true);
              if (current < last) check(false, 'negative or decreasing offset');
              last = current;
            }
          } else {
            for (let i = 0; i <= length; i++) {
              const current = size(positions.getBigInt64(i * 8, true));
              check(current >= last, 'negative or decreasing offset');
              last = current;
            }
          }
          if (typeof type === 'object' && 'child' in type) {
            const child = read(type.child);
            check(last <= child.length, 'list offset exceeds child length');
            if (type.kind === 'map') check(!child.nullCount && !child.children[0]!.nullCount, 'null map entry or key');
            children.push(child);
          } else data.push(nextBuffer(last));
        } else if (typeof type === 'object') {
          if (type.kind === 'struct') children.push(...type.fields.map(child => read(child, length)));
          else if (type.kind === 'fixedSizeList') children.push(read(type.child, length * type.size));
          else if (type.kind === 'decimal') data.push(nextBuffer(length * type.bitWidth / 8));
          else if (type.kind === 'fixedSizeBinary') data.push(nextBuffer(length * type.byteWidth));
          else throw new TypeError('Unsupported Arrow buffer layout');
        }
      }
      const result = new Vector(type, { length, nullCount, buffers: data, children });
      if (!dictionary) return result;
      const values = this.values.get(dictionary.id);
      check(values || nullCount === length, 'missing dictionary');
      return new DictionaryVector(result, values ?? vectorFromArray([], f.type));
    };
    const columns = s.fields.map(f => read(f, rows));
    check(node === nodes.length && buffer === buffers.length, 'unexpected field nodes or buffers');
    return new RecordBatch(s, columns, rows, metadata);
  }
}
