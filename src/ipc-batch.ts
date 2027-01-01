import { ChunkedVector } from './chunked.js';
import { countValid } from './buffers/bitmap.js';
import { isByteView, validateViews } from './buffers/byte-view.js';
import { DictionaryVector } from './dictionary.js';
import { decompress } from './buffers/compression.js';
import { checkReadLimit, type Compression, type readLimits } from './ipc-options.js';
import { check, size, view, type decodeMessage, type decodeSchema, type Meta } from './ipc-metadata.js';
import { equal, field, intervalWidths, numericArrays, offsetWidth, physical, schema, type Field, type Schema } from './schema.js';
import { RecordBatch } from './table.js';
import { isListView, listViewWidth, validateListView } from './list-view.js';
import { checkRunLength, validateRuns } from './run-end.js';
import { unionLayout } from './union.js';
import { makeVector, type Vector, vectorFromArray } from './vector.js';

const empty = new Uint8Array();
const discard = { schema: schema([]), slots: [-1] };
type Message = ReturnType<typeof decodeMessage>;
type SchemaInfo = ReturnType<typeof decodeSchema>;
export interface BatchBody {
  readonly length: number;
  subarray(start: number, end: number): Uint8Array;
}
interface BufferPlan {
  length: number;
  ranges: { offset: number; length: number }[];
}

function readCount(value: bigint) {
  check(value >= 0n && value <= 0x7fffffffn, 'record count outside int32 range');
  return Number(value);
}

// Node and buffer descriptors follow physical schema order, even when the
// caller requests columns in a different order. Plan this once per schema.
function project(info: SchemaInfo, names: readonly string[]) {
  const fields = info.schema.fields;
  const positions = new Map(fields.map((f, i) => [f.name, i]));
  const slots = new Int32Array(fields.length).fill(-1);
  const dictionaries = new Set<bigint>();
  function include(field: Field) {
    const dictionary = info.dictionaries.get(field);
    if (dictionary) dictionaries.add(dictionary.id);
    const type = field.type;
    if (typeof type === 'object') {
      if ('child' in type) include(type.child);
      else if ('fields' in type) type.fields.forEach(include);
    }
  }
  const selected = names.map((name, slot) => {
    const index = positions.get(name);
    if (index === undefined) throw new RangeError('Unknown column: ' + name);
    if (slots[index] !== -1) throw new TypeError('Duplicate field: ' + name);
    slots[index] = slot;
    const field = fields[index]!;
    if (info.dictionaries.size) include(field);
    return field;
  });
  return { schema: schema(selected, info.schema.metadata), slots, dictionaries, skippedBases: new Set<bigint>() };
}

export class BatchReader {
  private readonly values = new Map<bigint, Vector>();
  private readonly levels = new Map<bigint, (Vector | undefined)[]>();
  readonly schema: Schema;

  private readonly info: SchemaInfo;
  private readonly limits: ReturnType<typeof readLimits>;
  private readonly projection?: ReturnType<typeof project>;

  constructor(info: SchemaInfo, limits: ReturnType<typeof readLimits>) {
    this.info = info;
    this.limits = limits;
    if (limits.columns) this.projection = project(info, limits.columns);
    this.schema = this.projection?.schema ?? info.schema;
  }

  private dictionaryInfo(header: Meta) {
    const id = header.long(0);
    const entries = [...this.info.dictionaries.values()].filter(d => d.id === id);
    const entry = entries[0];
    check(entry && entries.every(d => equal(d.type, entry.type)), 'unknown or conflicting dictionary');
    const skippedBases = this.projection && !this.projection.dictionaries.has(id)
      ? this.projection.skippedBases : undefined;
    return { id, entry, source: schema([field('values', entry.type)]), skippedBases };
  }

  // Walk the same physical layout as decode, including nested and dictionary
  // fields. The planning pass only visits descriptors and never updates state.
  ranges(message: Message) {
    const plan: BufferPlan = { length: message.length, ranges: [] };
    if (message.kind === 2) {
      const { source, skippedBases } = this.dictionaryInfo(message.header);
      this.decode(message, plan, source, skippedBases ? discard : undefined);
    } else {
      this.decode(message, plan, this.info.schema, this.projection);
    }
    return plan.ranges;
  }

  dictionary(message: Message, body: BatchBody, format: 'file' | 'stream') {
    const delta = message.header.byte(2);
    const { id, entry, source, skippedBases } = this.dictionaryInfo(message.header);
    // File batches can be read in any order and share one dictionary per ID.
    // Replacing its base would change the meaning of earlier record batches.
    if (format === 'file' && !delta) {
      check(!(skippedBases ?? this.values).has(id), 'dictionary replacement in IPC file');
    }
    if (skippedBases) {
      check(!delta || skippedBases.has(id), 'dictionary delta without base');
      this.decode(message, body, source, discard);
      skippedBases.add(id);
      return;
    }
    const values = this.decode(message, body, source).columns[0]!;
    if (delta) {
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

  batch(message: Message, body: BatchBody): RecordBatch {
    const { columns, rows } = this.decode(message, body, this.info.schema, this.projection);
    return new RecordBatch(this.schema, columns, rows, message.metadata);
  }

  private decode(
    message: Message, body: BatchBody | BufferPlan, source: Schema,
    projection?: { schema: Schema; slots: ArrayLike<number> },
  ): { columns: Vector[]; rows: number } {
    const header = message.kind === 2 ? message.header.table(1) : message.header;
    let compression: Compression | undefined;
    if (header.slot(3)) {
      const codec = header.table(3);
      check(codec.byte(1) === 0 && codec.byte(0) <= 1, 'unsupported compression method or codec');
      compression = codec.byte(0) ? 'zstd' : 'lz4';
    }
    const { maxDecodedBytes, zstd } = this.limits;
    let decodedBytes = 0;
    const rows = readCount(header.long(0));
    const nodes = header.vector(1, 16), buffers = header.vector(2, 16);
    const variadic = header.vector(4, 8);
    const plan = 'subarray' in body ? undefined : body.ranges;
    let collect: BufferPlan['ranges'] | undefined;
    let node = 0, buffer = 0, viewIndex = 0;
    function nextBuffer(minimum: number, skip = false): Uint8Array {
      check(buffer < buffers.length, 'missing buffer');
      const p = buffers.start + (buffer++) * 16;
      const offset = size(header.data.getBigInt64(p, true));
      const length = size(header.data.getBigInt64(p + 8, true));
      check(offset + length <= body.length, 'buffer bounds');
      if (skip || !('subarray' in body)) {
        // Check the descriptor without touching the encoded payload.
        check(length >= (compression && length ? 8 : minimum), 'buffer bounds');
        if (collect && length) {
          // For compressed buffers, reject impossible budgets before issuing I/O.
          // The decoder checks the exact size once the payload arrives.
          decodedBytes += compression ? minimum : length;
          checkReadLimit('maxDecodedBytes', decodedBytes, maxDecodedBytes);
          collect.push({ offset, length });
        }
        return empty;
      }
      const bytes = body.subarray(offset, offset + length);
      const decoded = compression ? decompress(bytes, compression, decodedBytes, maxDecodedBytes, zstd) : bytes;
      check(decoded.length >= minimum, 'buffer bounds');
      decodedBytes += decoded.length;
      checkReadLimit('maxDecodedBytes', decodedBytes, maxDecodedBytes);
      return decoded;
    }
    const read = (f: Field, expected?: number, skip = false): Vector | undefined => {
      check(node < nodes.length, 'missing field node');
      const p = nodes.start + (node++) * 16;
      const length = readCount(header.data.getBigInt64(p, true));
      const nullCount = readCount(header.data.getBigInt64(p + 8, true));
      check(expected === undefined || length === expected, 'field length mismatch');
      check(nullCount <= length, 'null count exceeds length');
      const dictionary = this.info.dictionaries.get(f);
      const type = dictionary?.indices ?? f.type;
      if (skip && dictionary && nullCount !== length) {
        check(this.projection?.skippedBases.has(dictionary.id) || this.values.has(dictionary.id), 'missing dictionary');
      }
      const data: Uint8Array[] = [];
      const children: Vector[] = [];
      if (type === 'null') {
        check(nullCount === length, 'null vector count');
      } else if (typeof type === 'object' && type.kind === 'runEndEncoded') {
        // There is no parent buffer. The children have one row per run,
        // so check the physical count even when projection skips all data.
        checkRunLength(type, length);
        check(!nullCount && node < nodes.length, 'run-end parent or missing child');
        const first = nodes.start + node * 16;
        const count = readCount(header.data.getBigInt64(first, true));
        check(count <= length && !!count === !!length && !header.data.getBigInt64(first + 8, true), 'run-end count or validity');
        const ends = read(type.fields[0], count, skip);
        const values = read(type.fields[1], count, skip);
        if (skip) return;
        validateRuns(type, length, ends!, values!);
        children.push(ends!, values!);
      } else if (typeof type === 'object' && 'typeIds' in type) {
        check(!nullCount, 'union validity');
        // V4 includes a validity buffer descriptor before the type IDs.
        // V5 omits it. Both versions can use the same framing prefix.
        if (message.version === 3) nextBuffer(0, skip);
        data.push(nextBuffer(length, skip));
        const dense = type.kind === 'denseUnion';
        if (dense) data.push(nextBuffer(length * 4, skip));
        if (skip) {
          for (const child of type.fields) read(child, dense ? undefined : length, true);
          return;
        }
        for (const child of type.fields) children.push(read(child, dense ? undefined : length)!);
        const layout = unionLayout(type.typeIds, length, data, children);
        check(layout !== 'invalid', 'invalid union child or offset');
        return makeVector(type, { length, nullCount, buffers: data, children }, 0, layout === 'view');
      } else {
        const bitmapSize = Math.ceil(length / 8);
        const validity = nextBuffer(nullCount ? bitmapSize : 0, skip);
        if (validity.length) {
          check(validity.length >= bitmapSize, 'short validity bitmap');
          check(length - countValid(validity, 0, length) === nullCount, 'inconsistent validity bitmap');
        }
        data.push(validity);
        const numeric = physical(type);
        if (numeric) data.push(nextBuffer(length * numericArrays[numeric].BYTES_PER_ELEMENT, skip));
        else if (type === 'float16') data.push(nextBuffer(length * 2, skip));
        else if (type === 'bool') data.push(nextBuffer(bitmapSize, skip));
        else if (isByteView(type)) {
          // Consume counts in physical field order, including skipped subtrees.
          check(viewIndex < variadic.length, 'missing variadic buffer count');
          const count = Number(header.data.getBigInt64(variadic.start + 8 * viewIndex++, true));
          const views = nextBuffer(length * 16, skip);
          check(count >= 0 && count <= buffers.length - buffer, 'invalid variadic buffer count');
          data.push(views);
          for (let i = 0; i < count; i++) {
            const payload = nextBuffer(0, skip);
            if (!skip) data.push(payload);
          }
          if (skip) return;
          return makeVector(type, { length, nullCount, buffers: data, children }, 0, !validateViews(data, length));
        } else if (isListView(type)) {
          const bytes = length * listViewWidth(type);
          data.push(nextBuffer(bytes, skip), nextBuffer(bytes, skip));
          const child = read(type.child, undefined, skip);
          if (skip) return;
          children.push(child!);
          const packed = validateListView(type, data, length, child!.length);
          return makeVector(type, { length, nullCount, buffers: data, children }, 0, !packed);
        } else if (offsetWidth(type)) {
          const width = offsetWidth(type);
          const offsets = nextBuffer(length ? width * (length + 1) : 0, skip);
          if (skip) {
            if (typeof type === 'object' && 'child' in type) read(type.child, undefined, true);
            else nextBuffer(0, true);
            return;
          }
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
            const child = read(type.child)!;
            check(last <= child.length, 'list offset exceeds child length');
            if (type.kind === 'map') check(!child.nullCount && !child.children[0]!.nullCount, 'null map entry or key');
            children.push(child);
          } else data.push(nextBuffer(last));
        } else if (typeof type === 'object') {
          if (type.kind === 'struct') {
            for (const field of type.fields) {
              const child = read(field, length, skip);
              if (child) children.push(child);
            }
          } else if (type.kind === 'fixedSizeList') {
            const child = read(type.child, length * type.size, skip);
            if (child) children.push(child);
          } else if (type.kind === 'decimal') data.push(nextBuffer(length * type.bitWidth / 8, skip));
          else if (type.kind === 'interval') data.push(nextBuffer(length * intervalWidths[type.unit], skip));
          else if (type.kind === 'fixedSizeBinary') data.push(nextBuffer(length * type.byteWidth, skip));
          else throw new TypeError('Unsupported Arrow buffer layout');
        }
      }
      if (skip) return;
      const result = makeVector(type, { length, nullCount, buffers: data, children });
      if (!dictionary) return result;
      const values = this.values.get(dictionary.id);
      check(values || nullCount === length, 'missing dictionary');
      return new DictionaryVector(result, values ?? vectorFromArray([], f.type));
    };
    const output = plan ? discard.schema : projection?.schema ?? source;
    const columns = new Array<Vector>(output.fields.length);
    for (let i = 0; i < source.fields.length; i++) {
      const slot = projection ? projection.slots[i]! : i;
      // During planning, visit every subtree in skip mode but collect ranges
      // only for selected top-level fields and their descendants.
      if (plan) collect = slot < 0 ? undefined : plan;
      const column = read(source.fields[i]!, rows, !!plan || slot < 0);
      if (column) columns[slot] = column;
    }
    check(viewIndex === variadic.length, 'unexpected variadic buffer counts');
    check(node === nodes.length && buffer === buffers.length, 'unexpected field nodes or buffers');
    // A dictionary may contain unused entries. Validate logical fields once the
    // referencing batch supplies its indices and parent validity masks.
    return { columns, rows };
  }
}
