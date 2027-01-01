import { maxNestingDepth } from './ipc-options.js';
import {
  decimal, field, interval, intervalUnits, schema, timestamp, units, type DataType, type Field, type Metadata, type NumericType,
} from './schema.js';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new RangeError('Invalid Arrow IPC: ' + reason);
}

export function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function size(n: bigint): number {
  check(n >= 0n && n <= BigInt(Number.MAX_SAFE_INTEGER), 'invalid size or offset');
  return Number(n);
}

// FlatBuffers tables use a signed displacement to the vtable and unsigned forward references.
export class Meta {
  private readonly vtable: number;
  private readonly end: number;
  private readonly objectSize: number;
  readonly data: DataView;
  private readonly pos: number;

  constructor(data: DataView, pos = data.getUint32(0, true)) {
    this.data = data;
    this.pos = pos;
    check(pos >= 4 && pos + 4 <= data.byteLength, 'table offset');
    this.vtable = pos - data.getInt32(pos, true);
    check(this.vtable >= 0 && this.vtable + 4 <= data.byteLength, 'vtable offset');
    const length = data.getUint16(this.vtable, true);
    this.end = this.vtable + length;
    check(length >= 4 && length % 2 === 0 && this.end <= data.byteLength, 'vtable length');
    this.objectSize = data.getUint16(this.vtable + 2, true);
    check(this.objectSize >= 4 && pos + this.objectSize <= data.byteLength, 'table length');
  }

  slot(index: number, width = 4): number {
    const entry = this.vtable + 4 + 2 * index;
    if (entry + 2 > this.end) return 0;
    const offset = this.data.getUint16(entry, true);
    if (!offset) return 0;
    check(offset >= 4 && offset + width <= this.objectSize, 'field offset');
    return this.pos + offset;
  }
  byte(index: number) { const p = this.slot(index, 1); return p ? this.data.getUint8(p) : 0; }
  short(index: number, fallback = 0) { const p = this.slot(index, 2); return p ? this.data.getInt16(p, true) : fallback; }
  int(index: number, fallback = 0) { const p = this.slot(index); return p ? this.data.getInt32(p, true) : fallback; }
  long(index: number) { const p = this.slot(index, 8); return p ? this.data.getBigInt64(p, true) : 0n; }

  private ref(pos: number): number {
    const offset = this.data.getUint32(pos, true);
    check(offset >= 4 && pos + offset + 4 <= this.data.byteLength, 'reference offset');
    return pos + offset;
  }
  table(index: number): Meta {
    const pos = this.slot(index);
    check(pos, 'missing table');
    return new Meta(this.data, this.ref(pos));
  }
  vector(index: number, width: number): { start: number; length: number } {
    const pos = this.slot(index);
    if (!pos) return { start: 0, length: 0 };
    const base = this.ref(pos);
    const length = this.data.getUint32(base, true);
    check(base + 4 + length * width <= this.data.byteLength, 'truncated metadata vector');
    return { start: base + 4, length };
  }
  tables(index: number, budget?: { remaining: number }): Meta[] {
    const { start, length } = this.vector(index, 4);
    if (budget) {
      check(length <= budget.remaining, 'schema field count exceeds metadata budget');
      budget.remaining -= length;
    }
    return Array.from({ length }, (_, i) => new Meta(this.data, this.ref(start + i * 4)));
  }
  string(index: number): string {
    const { start, length } = this.vector(index, 1);
    if (start) check(start + length < this.data.byteLength && !this.data.getUint8(start + length), 'unterminated metadata string');
    return decoder.decode(new Uint8Array(this.data.buffer, this.data.byteOffset + start, length));
  }
  metadata(index: number): Metadata {
    return Object.fromEntries(this.tables(index).map(kv => [kv.string(0), kv.string(1)]));
  }
}

function integer(t: Meta): NumericType {
  const width = t.int(0);
  check([8, 16, 32, 64].includes(width), 'integer width');
  return ((t.byte(1) ? 'int' : 'uint') + width) as NumericType;
}

function decodeType(id: number, t: Meta, children: Field[]): DataType {
  if (![12, 13, 14, 16, 17, 21, 22, 25, 26].includes(id)) check(!children.length, 'unexpected child fields');
  switch (id) {
    case 1: return 'null';
    case 2: return integer(t);
    case 3:
      if (t.short(0) === 0) return 'float16';
      check(t.short(0) === 1 || t.short(0) === 2, 'unsupported float precision');
      return t.short(0) === 1 ? 'float32' : 'float64';
    case 4: return 'binary';
    case 5: return 'utf8';
    case 6: return 'bool';
    case 7: {
      const width = t.int(2, 128);
      check(width === 32 || width === 64 || width === 128 || width === 256, 'unsupported decimal width');
      return decimal(t.int(0), t.int(1), width);
    }
    case 8:
      check([0, 1].includes(t.short(0, 1)), 'date unit');
      return t.short(0, 1) ? 'date64' : 'date32';
    case 9: case 10: case 18: {
      const unit = units[t.short(0, id === 10 ? 0 : 1)];
      check(unit, 'time unit');
      if (id === 10) return timestamp(unit, t.slot(1) ? t.string(1) : undefined);
      if (id === 9) check(t.int(1, 32) === (unit === 's' || unit === 'ms' ? 32 : 64), 'time width');
      return { kind: id === 9 ? 'time' : 'duration', unit };
    }
    case 11: {
      const unit = intervalUnits[t.short(0)];
      check(unit, 'interval unit');
      return interval(unit);
    }
    case 12: case 16: case 17: case 21: case 25: case 26: {
      check(children.length === 1, 'list child count');
      const child = children[0]!;
      if (id === 16) return { kind: 'fixedSizeList', size: t.int(0), child };
      if (id === 17) return { kind: 'map', keysSorted: !!t.byte(0), child };
      if (id === 25 || id === 26) return { kind: id === 25 ? 'listView' : 'largeListView', child };
      return { kind: id === 12 ? 'list' : 'largeList', child };
    }
    case 22:
      check(children.length === 2, 'run-end child count');
      return { kind: 'runEndEncoded', fields: [children[0]!, children[1]!] };
    case 19: return 'largeBinary';
    case 20: return 'largeUtf8';
    case 23: return 'binaryView';
    case 24: return 'utf8View';
    case 13: return { kind: 'struct', fields: children };
    case 14: {
      const mode = t.short(0);
      check(mode === 0 || mode === 1, 'union mode');
      const ids = t.vector(1, 4);
      check(!ids.length || ids.length === children.length, 'union type id count');
      const typeIds = children.map((_, i) => ids.length ? t.data.getInt32(ids.start + 4 * i, true) : i);
      return { kind: mode ? 'denseUnion' : 'sparseUnion', fields: children, typeIds };
    }
    case 15: return { kind: 'fixedSizeBinary', byteWidth: t.int(0) };
    default: throw new TypeError('Unsupported Arrow type id ' + id);
  }
}

export interface Dictionary {
  id: bigint;
  indices: NumericType;
  type: DataType;
}

export function decodeSchema(header: Meta) {
  check(header.short(0) === 0, 'unsupported big-endian schema');
  const dictionaries = new Map<Field, Dictionary>();
  // Each field normally occupies at least one four-byte reference. Count
  // expanded fields across the entire schema before allocating each array.
  const fieldsLeft = { remaining: Math.floor(header.data.byteLength / 4) };
  function decodeField(t: Meta, depth: number): Field {
    check(depth < maxNestingDepth, 'schema nesting limit');
    const children = t.tables(5, fieldsLeft).map(child => decodeField(child, depth + 1));
    const type = decodeType(t.byte(2), t.table(3), children);
    if (typeof type === 'object' && type.kind === 'runEndEncoded') {
      check(!dictionaries.has(type.fields[0]), 'dictionary-encoded run ends');
    }
    const f = field(t.string(0), type, !!t.byte(1), t.metadata(6));
    if (t.slot(4)) {
      const dict = t.table(4);
      check(dict.short(3) === 0, 'unsupported dictionary kind');
      dictionaries.set(f, { id: dict.long(0), indices: dict.slot(1) ? integer(dict.table(1)) : 'int32', type });
    }
    return f;
  }
  const fields = header.tables(1, fieldsLeft).map(t => decodeField(t, 0));
  return { schema: schema(fields, header.metadata(2)), dictionaries };
}

export function decodeMessage(bytes: Uint8Array) {
  const message = new Meta(view(bytes));
  const version = message.short(0);
  check(version === 3 || version === 4, 'unsupported metadata version');
  const kind = message.byte(1);
  check(kind === 1 || kind === 2 || kind === 3, 'unsupported message');
  return { version, kind, header: message.table(2), length: size(message.long(3)), metadata: message.metadata(4) };
}
