import { aligned } from './buffers/alignment.js';
import { decodeUtf8, packBytes, Utf8Cache } from './buffers/utf8.js';
import { appendBits, bit, countValid, setBit } from './buffers/bitmap.js';
import { combineViews, isByteView, packViews, validateViews } from './buffers/byte-view.js';
import { halfBits, halfNumber } from './buffers/float16.js';
import { combineListViews, isListView, listViewBuffers, listViewRanges, listViewWidth, validateListView } from './list-view.js';
import { buildRuns, combineRuns, runIndex, validateRuns } from './run-end.js';
import { maskedUnionNull, maskedValue, unionChildById, unionLayout } from './union.js';
import {
  equal, field, intervalWidths, list, numericArrays, offsetWidth, physical, struct, validateType,
  type DataType, type NumericType, type TypedArray, type ValueOf,
} from './schema.js';

export type Values = readonly unknown[] | TypedArray;
export type InferredType<A extends Values> =
  A extends TypedArray ? { [K in NumericType]: A[typeof Symbol.toStringTag] extends InstanceType<(typeof numericArrays)[K]>[typeof Symbol.toStringTag] ? K : never }[NumericType] :
  A extends readonly (null | undefined)[] ? 'null' :
  A extends readonly (number | null | undefined)[] ? 'float64' :
  A extends readonly (bigint | null | undefined)[] ? 'int64' :
  A extends readonly (boolean | null | undefined)[] ? 'bool' :
  A extends readonly (string | null | undefined)[] ? 'utf8' :
  A extends readonly (Uint8Array | null | undefined)[] ? 'binary' : DataType;

const empty = new Uint8Array();
export function bytesOf(array: ArrayBufferView): Uint8Array {
  return new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
}

function infer(values: Values, sample?: unknown): DataType {
  for (const [type, Ctor] of Object.entries(numericArrays)) {
    if (values instanceof Ctor) return type as NumericType;
  }
  if (sample === undefined) { sample = (values as readonly unknown[]).find(v => v != null); }
  if (sample == null) return 'null';
  if (typeof sample === 'boolean') return 'bool';
  if (typeof sample === 'string') return 'utf8';
  if (typeof sample === 'bigint') return 'int64';
  if (typeof sample === 'number') return 'float64';
  if (sample instanceof Uint8Array) return 'binary';
  const rows = values as readonly unknown[];
  if (Array.isArray(sample)) return list(infer(rows.flatMap(row => Array.isArray(row) ? row : [])));
  if (isRow(sample)) {
    const keys = new Set(rows.flatMap(row => isRow(row) ? Object.keys(row) : []));
    return struct([...keys].map(name => field(name, infer(rows.map(row => property(row, name))))));
  }
  throw new TypeError('Cannot infer Arrow type for value');
}

export function property(row: unknown, name: string): unknown {
  return isRow(row) && Object.hasOwn(row, name) ? row[name] : null;
}
export function isRow(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function numericValues(type: NumericType, values: Values): TypedArray {
  const Ctor = numericArrays[type];
  if (values instanceof Ctor) return values;
  const data = new Ctor(values.length);
  const integer = !type.startsWith('float');
  for (let i = 0; i < values.length; ++i) {
    const value = values[i];
    if (value == null) continue;
    if (type === 'int64' || type === 'uint64') {
      if (typeof value !== 'bigint') throw new TypeError('Expected bigint for ' + type);
      data[i] = value;
    } else {
      if (typeof value !== 'number') throw new TypeError('Expected number for ' + type);
      data[i] = value;
    }
    if (integer && data[i] !== value) throw new RangeError('Value out of range for ' + type);
  }
  return data;
}

function intervalInt(value: unknown, name: string): number {
  if (typeof value !== 'number') throw new TypeError('Expected number for interval ' + name);
  if ((value | 0) !== value) throw new RangeError('Value out of range for interval ' + name);
  return value;
}

function offsetsFor(lengths: readonly number[], width: number): Int32Array | BigInt64Array {
  const offsets = width === 8 ? new BigInt64Array(lengths.length + 1) : new Int32Array(lengths.length + 1);
  let total = 0;
  for (let i = 0; i < lengths.length; ++i) {
    total += lengths[i]!;
    if (!Number.isSafeInteger(total) || (width !== 8 && total > 0x7fffffff)) throw new RangeError('Arrow offset exceeds range');
    offsets[i + 1] = width === 8 ? BigInt(total) : total;
  }
  return offsets;
}

function build(type: DataType, values: Values): Layout {
  const length = values.length;
  if (type === 'null') {
    for (const v of values) if (v != null) throw new TypeError('Expected null');
    return { length, nullCount: length, buffers: [], children: [] };
  }
  if (typeof type === 'object' && type.kind === 'runEndEncoded') {
    const { ends, runs } = buildRuns(type, values);
    return { length, nullCount: 0, buffers: [], children: [
      vectorFromArray(ends, type.fields[0].type), vectorFromArray(runs, type.fields[1].type),
    ] };
  }
  if (typeof type === 'object' && 'typeIds' in type) {
    const ids = new Uint8Array(length);
    const dense = type.kind === 'denseUnion';
    const offsets = dense ? new Int32Array(length) : undefined;
    const children = type.fields.map(f => dense || !length ? [] : Array<unknown>(length).fill(maskedValue(f.type)));
    for (let i = 0; i < length; i++) {
      const item = values[i];
      if (!isRow(item)) throw new TypeError('Expected a tagged union value');
      const typeId = item.typeId;
      if (typeof typeId !== 'number') throw new TypeError('Expected a tagged union value');
      const pos = type.typeIds.indexOf(typeId);
      if (pos < 0) throw new RangeError('Invalid union type id');
      const field = type.fields[pos]!;
      const input = item.value;
      if (input == null && !field.nullable) throw new TypeError('Null in required field ' + field.name);
      const value = input === maskedUnionNull ? null : input;
      ids[i] = typeId;
      const child = children[pos]!;
      if (offsets) {
        offsets[i] = child.length;
        child.push(value);
      } else child[i] = value;
    }
    return { length, nullCount: 0, buffers: offsets ? [ids, bytesOf(offsets)] : [ids],
      children: children.map((column, i) => vectorFromArray(column, type.fields[i]!.type)) };
  }
  let nullCount = 0;
  let valid = empty;
  if (Array.isArray(values)) {
    for (let i = 0; i < length; i++) {
      if (values[i] != null) continue;
      if (!nullCount) valid = new Uint8Array(Math.ceil(length / 8)).fill(255);
      valid[i >>> 3] = valid[i >>> 3]! & ~(1 << (i & 7));
      nullCount++;
    }
    if (nullCount && (length & 7)) valid[valid.length - 1] = valid[valid.length - 1]! & ((1 << (length & 7)) - 1);
  }
  const buffers: Uint8Array[] = [valid];
  const children: Vector[] = [];
  const numeric = physical(type);
  if (numeric) {
    buffers.push(bytesOf(numericValues(numeric, values)));
  } else if (type === 'float16') {
    const bits = new Uint16Array(length);
    for (let i = 0; i < length; i++) {
      const value = values[i];
      if (value == null) continue;
      if (typeof value !== 'number') throw new TypeError('Expected number for float16');
      bits[i] = halfBits(value);
    }
    buffers.push(bytesOf(bits));
  } else if (type === 'bool') {
    const bits = new Uint8Array(Math.ceil(length / 8));
    for (let i = 0; i < length; ++i) {
      const value = values[i];
      if (value != null && typeof value !== 'boolean') throw new TypeError('Expected boolean');
      if (value) setBit(bits, i);
    }
    buffers.push(bits);
  } else if (isByteView(type)) {
    packViews(buffers, values, type === 'utf8View');
  } else if (typeof type === 'object') {
    switch (type.kind) {
      case 'list': case 'largeList': case 'listView': case 'largeListView': case 'fixedSizeList': case 'map': {
        const items: unknown[] = [];
        const sizes: number[] = [];
        const entry = type.child.type;
        for (const v of values) {
          if (type.kind === 'map' && typeof entry === 'object' && entry.kind === 'struct') {
            if (v != null && !(v instanceof Map) && !Array.isArray(v)) throw new TypeError('Expected Map or entry pairs');
            const base = items.length;
            for (const pair of v ?? []) {
              if (!Array.isArray(pair) || pair.length !== 2 || pair[0] == null) throw new TypeError('Invalid map entry');
              items.push({ [entry.fields[0]!.name]: pair[0], [entry.fields[1]!.name]: pair[1] });
            }
            sizes.push(items.length - base);
          } else {
            if (v != null && !Array.isArray(v)) throw new TypeError('Expected array for list');
            if (type.kind === 'fixedSizeList') {
              if (v != null && v.length !== type.size) throw new RangeError('Fixed-size list length mismatch');
              if (type.size * length > 0x7fffffff) throw new RangeError('Fixed-size list child too large');
              if (v == null) {
                const hidden = type.size ? maskedValue(type.child.type) : null;
                for (let k = 0; k < type.size; k++) items.push(hidden);
                continue;
              }
            } else sizes.push(v?.length ?? 0);
            if (v) for (const item of v) {
              if (item == null && !type.child.nullable) throw new TypeError('Null in required list element');
              items.push(item);
            }
          }
        }
        if (isListView(type)) {
          const output = listViewBuffers(listViewWidth(type), length);
          let start = 0;
          for (let i = 0; i < length; i++) {
            output.set(i, start, sizes[i]!);
            start += sizes[i]!;
          }
          buffers.push(output.offsets, output.sizes);
        } else if (type.kind !== 'fixedSizeList') buffers.push(bytesOf(offsetsFor(sizes, offsetWidth(type))));
        children.push(vectorFromArray(items, type.child.type));
        break;
      }
      case 'struct':
        for (const v of values) if (v != null && !isRow(v)) throw new TypeError('Expected object for struct');
        for (const f of type.fields) {
          const column = Array.from(values as readonly unknown[], row => {
            if (row == null) return maskedValue(f.type);
            const v = property(row, f.name);
            if (v == null && !f.nullable) throw new TypeError('Null in required field ' + f.name);
            return v;
          });
          children.push(vectorFromArray(column, f.type));
        }
        break;
      case 'interval': {
        // Year-month uses the int32 path above. The other layouts keep
        // independent signed components, even when their signs differ.
        const width = intervalWidths[type.unit];
        const bytes = new Uint8Array(length * width);
        const data = new DataView(bytes.buffer);
        for (let i = 0; i < length; i++) {
          const value = values[i];
          if (value == null) continue;
          if (!isRow(value)) throw new TypeError('Expected an interval object');
          const pos = i * width;
          const days = intervalInt(value.days, 'days');
          if (type.unit === 'dayTime') {
            data.setInt32(pos, days, true);
            data.setInt32(pos + 4, intervalInt(value.milliseconds, 'milliseconds'), true);
          } else {
            const ns = value.nanoseconds;
            if (typeof ns !== 'bigint') throw new TypeError('Expected bigint for interval nanoseconds');
            if (BigInt.asIntN(64, ns) !== ns) throw new RangeError('Value out of range for interval nanoseconds');
            data.setInt32(pos, intervalInt(value.months, 'months'), true);
            data.setInt32(pos + 4, days, true);
            data.setBigInt64(pos + 8, ns, true);
          }
        }
        buffers.push(bytes);
        break;
      }
      case 'fixedSizeBinary': case 'decimal': {
        const width = type.kind === 'decimal' ? type.bitWidth / 8 : type.byteWidth;
        const bytes = new Uint8Array(length * width);
        for (let i = 0; i < length; ++i) {
          const value = values[i];
          if (value == null) continue;
          if (type.kind === 'fixedSizeBinary') {
            if (!(value instanceof Uint8Array) || value.length !== width) throw new TypeError('Invalid fixed-size binary value');
            bytes.set(value, i * width);
          } else {
            if (typeof value !== 'bigint') throw new TypeError('Expected unscaled bigint for decimal');
            if ((value < 0n ? -value : value).toString().length > type.precision) throw new RangeError('Decimal exceeds precision');
            let n = value;
            for (let j = 0; j < width; ++j, n >>= 8n) bytes[i * width + j] = Number(n & 255n);
          }
        }
        buffers.push(bytes);
        break;
      }
    }
  }
  return { length, nullCount, buffers, children };
}

export interface Layout {
  deferred?: true;
  length: number;
  nullCount: number;
  buffers: readonly Uint8Array[];
  children: readonly Vector[];
}

function packedBitmap(bytes: Uint8Array, length: number) {
  const tail = length & 7;
  return bytes.length === Math.ceil(length / 8) && (!tail || !(bytes[bytes.length - 1]! >>> tail));
}

function bitmapRange(bytes: Uint8Array, offset: number, length: number) {
  if (!length) return empty;
  if (offset % 8 === 0) {
    const range = bytes.subarray(offset / 8, Math.ceil((offset + length) / 8));
    if (packedBitmap(range, length)) return range;
  }
  const result = new Uint8Array(Math.ceil(length / 8));
  appendBits(result, 0, bytes, offset, length);
  return result;
}

function childValue(vector: Vector, index: number): unknown {
  return vector.get(index);
}

export class Vector<T extends DataType = DataType> implements Iterable<ValueOf<T> | null> {
  readonly length: number;
  readonly nullCount: number;
  private readonly layout: Layout;
  get buffers(): readonly Uint8Array[] { return this.layout.buffers; }
  get children(): readonly Vector[] { return this.layout.children; }
  protected readonly numbers?: TypedArray;
  protected readonly offsets?: Int32Array | BigInt64Array;
  private readonly listRange?: (index: number) => { start: number; size: number };

  readonly type: T;
  readonly offset: number;
  readonly isSlice: boolean;

  /** @internal */
  constructor(type: T, layout: Layout, offset = 0, isSlice = false) {
    this.type = type;
    this.offset = offset;
    this.isSlice = isSlice;
    this.length = layout.length;
    this.nullCount = layout.nullCount;
    this.layout = layout;
    if (layout.deferred) return;
    const numeric = physical(type);
    if (numeric) {
      const Ctor: new (buffer: ArrayBufferLike, offset: number, length: number) => TypedArray = numericArrays[numeric];
      const data = aligned(this.buffers[1]!, numericArrays[numeric].BYTES_PER_ELEMENT, offset + this.length);
      this.numbers = new Ctor(data.buffer, data.byteOffset, offset + this.length);
    } else if (type === 'float16') {
      const data = aligned(this.buffers[1]!, 2, offset + this.length);
      this.numbers = new Uint16Array(data.buffer, data.byteOffset, offset + this.length);
    } else if (isListView(type)) {
      this.listRange = listViewRanges(this.buffers, listViewWidth(type));
    } else if (offsetWidth(type)) {
      const width = offsetWidth(type);
      const count = offset + this.length + 1;
      const data = aligned(this.buffers[1]!, width, count);
      this.offsets = width === 8 ? new BigInt64Array(data.buffer, data.byteOffset, count)
        : new Int32Array(data.buffer, data.byteOffset, count);
    }
  }

  /** Byte or child position at a variable-width value boundary. */
  valueOffset(index: number): number {
    if (!Number.isInteger(index) || index < 0 || index > this.length) throw new RangeError('Invalid offset index');
    if (this.layout.deferred) return this.compact().valueOffset(index);
    if (this.offsets) return Number(this.offsets[this.offset + index]);
    if (typeof this.type === 'object' && this.type.kind === 'fixedSizeList') return (this.offset + index) * this.type.size;
    throw new TypeError('Expected an offset-based vector');
  }

  /** Physical child and row selected by a union type id. */
  unionEntry(index: number): { child: number; row: number } {
    const type = this.type;
    if (typeof type !== 'object' || !('typeIds' in type)) throw new TypeError('Expected union vector');
    if (!Number.isInteger(index) || index < 0 || index >= this.length) throw new RangeError('Invalid union row');
    const i = index + this.offset;
    const child = type.typeIds.indexOf(this.buffers[0]![i]!);
    const bytes = this.buffers[1];
    const row = bytes ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getInt32(i * 4, true) : i;
    return { child, row };
  }

  /** A ListView's independent offset and size in its child vector. */
  listViewRange(index: number): { start: number; size: number } {
    if (!Number.isInteger(index) || index < 0 || index >= this.length) throw new RangeError('Invalid list view row');
    if (this.layout.deferred) return this.compact().listViewRange(index);
    if (!this.listRange) throw new TypeError('Expected list view vector');
    return this.listRange(this.offset + index);
  }

  isValid(index: number): boolean {
    if (!Number.isInteger(index) || index < 0 || index >= this.length || this.type === 'null') return false;
    if (typeof this.type === 'object' && this.type.kind === 'runEndEncoded') {
      return this.children[1]!.isValid(runIndex(this.children[0]!, this.offset + index));
    }
    return !this.nullCount || bit(this.buffers[0]!, this.offset + index);
  }

  get(index: number): ValueOf<T> | null {
    if (!Number.isInteger(index) || index < 0 || index >= this.length || this.type === 'null') return null;
    const i = this.offset + index;
    if (this.nullCount && !bit(this.layout.buffers[0]!, i)) return null;
    if (this.numbers) {
      const n = this.numbers[i]!;
      return (this.type === 'float16' ? halfNumber(Number(n)) : n) as ValueOf<T>;
    }
    if (this.type === 'bool') return bit(this.layout.buffers[1]!, i) as ValueOf<T>;
    return this.value(i) as ValueOf<T>;
  }

  // Rebuilding a vector requires tagged union inputs. Normal get() calls
  // keep returning just the active child, even when the union is nested.
  protected static inputValue(vector: Vector, index: number): unknown {
    const type = vector.type;
    if (typeof type !== 'object' || !('fields' in type || 'child' in type)) return vector.get(index);
    if (!vector.isValid(index)) return maskedValue(type);
    if (vector.layout.deferred) return Vector.inputValue(vector.compact(), index);
    return vector.value(vector.offset + index, true);
  }

  private value(i: number, tagged = false): unknown {
    const read = tagged ? Vector.inputValue : childValue;
    const type = this.type;
    if (typeof type === 'object' && type.kind === 'runEndEncoded') {
      return read(this.children[1]!, runIndex(this.children[0]!, i));
    }
    if (this.listRange) {
      const { start, size } = this.listRange(i);
      return Array.from({ length: size }, (_, j) => read(this.children[0]!, start + j));
    }
    if (typeof type === 'object' && 'typeIds' in type) {
      const { child, row } = this.unionEntry(i - this.offset);
      const value = read(this.children[child]!, row);
      return tagged ? { typeId: type.typeIds[child], value } : value;
    }
    if (typeof type === 'object' && type.kind === 'fixedSizeList') {
      return Array.from({ length: type.size }, (_, j) => read(this.children[0]!, i * type.size + j));
    }
    if (this.offsets) {
      const start = Number(this.offsets[i]), end = Number(this.offsets[i + 1]);
      if (typeof type === 'object') {
        const items = [];
        const child = this.children[0]!;
        if (type.kind === 'map') {
          // Map offsets address the entry struct, which can itself be a slice.
          const keys = child.children[0]!, values = child.children[1]!;
          for (let j = start + child.offset; j < end + child.offset; j++) items.push([read(keys, j), read(values, j)]);
        } else {
          for (let j = start; j < end; j++) items.push(read(child, j));
        }
        return items;
      }
      const data = this.buffers[2]!;
      return type === 'utf8' || type === 'largeUtf8' ? decodeUtf8(data, start, end) : data.subarray(start, end);
    }
    if (typeof type === 'object') {
      if (type.kind === 'struct') return Object.fromEntries(type.fields.map((f, k) => [f.name, read(this.children[k]!, i)]));
      const data = this.buffers[1]!;
      if (type.kind === 'fixedSizeBinary') return data.subarray(i * type.byteWidth, (i + 1) * type.byteWidth);
      if (type.kind === 'decimal') {
        const width = type.bitWidth / 8;
        let value = 0n;
        for (let j = width - 1; j >= 0; j--) value = (value << 8n) | BigInt(data[i * width + j]!);
        return BigInt.asIntN(type.bitWidth, value);
      }
    }
    throw new Error('Invalid Arrow layout');
  }

  slice(start = 0, end = this.length): Vector<T> {
    const [first, last] = sliceBounds(this.length, start, end);
    const length = last - first;
    let nullCount = 0;
    if (length === this.length) nullCount = this.nullCount;
    else if (this.nullCount === this.length) nullCount = length;
    else if (this.nullCount && length) {
      const bitmap = this.buffers[0]!;
      const removed = this.length - length;
      // For a wide slice, subtract the nulls in the two discarded ranges.
      if (removed < length) {
        const validBefore = countValid(bitmap, this.offset, first);
        const validAfter = countValid(bitmap, this.offset + last, this.length - last);
        nullCount = this.nullCount - (removed - validBefore - validAfter);
      } else {
        nullCount = length - countValid(bitmap, this.offset + first, length);
      }
    }
    return makeVector(this.type, {
      length, nullCount, buffers: this.buffers, children: this.children,
    }, this.offset + first, true);
  }

  private byteWidth(): number {
    if (this.numbers) return this.numbers.BYTES_PER_ELEMENT;
    if (typeof this.type === 'object') {
      if (this.type.kind === 'decimal') return this.type.bitWidth / 8;
      if (this.type.kind === 'interval') return intervalWidths[this.type.unit];
      if (this.type.kind === 'fixedSizeBinary') return this.type.byteWidth;
    }
    throw new TypeError('Invalid fixed-width type');
  }

  /** Combine column buffers directly, including sliced chunks and offset-based child arrays. */
  static concat<T extends DataType>(type: T, parts: readonly Vector<T>[]): Vector<T> {
    let length = 0, nullCount = 0;
    for (const part of parts) {
      if (!equal(part.type, type)) throw new TypeError('Column type mismatch');
      length += part.length;
      nullCount += part.nullCount;
    }
    if (length > 0x7fffffff) throw new RangeError('Combined column exceeds int32 length');
    if (parts.length === 0) return vectorFromArray([], type);
    if (parts.length === 1) return parts[0]!;
    if (parts.some(part => part.layout.deferred)) parts = parts.map(part => part.layout.deferred ? part.compact() : part);
    if (typeof type === 'object' && 'typeIds' in type) return combineUnions(type, parts, length);
    if (typeof type === 'object' && type.kind === 'runEndEncoded') return rebaseRuns(type, parts, length);
    const buffers: Uint8Array[] = [], children: Vector[] = [];
    function bitmap(validity: boolean) {
      const bytes = new Uint8Array(Math.ceil(length / 8));
      let base = 0;
      for (const part of parts) {
        const source = validity ? (part.nullCount ? part.buffers[0] : undefined) : part.buffers[1];
        appendBits(bytes, base, source, part.offset, part.length);
        base += part.length;
      }
      return bytes;
    }
    if (type !== 'null') buffers.push(nullCount ? bitmap(true) : empty);
    if (type === 'bool') {
      buffers.push(bitmap(false));
    } else if (isByteView(type)) {
      combineViews(buffers, parts, length);
    } else if (isListView(type)) {
      children.push(Vector.concat(type.child.type, combineListViews(type, buffers, parts, length)).compact());
    } else if (offsetWidth(type)) {
      const large = offsetWidth(type) === 8;
      const offsets = large ? new BigInt64Array(length + 1) : new Int32Array(length + 1);
      let total = 0, index = 0;
      const ranges = parts.map(part => {
        const source = part.offsets!;
        const first = Number(source[part.offset]);
        const last = Number(source[part.offset + part.length]);
        if (!large && total + last - first > 0x7fffffff) throw new RangeError('Combined offsets exceed int32');
        for (let i = 1; i <= part.length; ++i) {
          const value = total + Number(source[part.offset + i]) - first;
          offsets[++index] = large ? BigInt(value) : value;
        }
        const base = total;
        total += last - first;
        return { part, first, last, base };
      });
      buffers.push(bytesOf(offsets));
      if (typeof type === 'object' && 'child' in type) {
        children.push(Vector.concat(type.child.type, ranges.map(({ part, first, last }) => part.children[0]!.slice(first, last))));
      } else {
        const data = new Uint8Array(total);
        for (const { part, first, last, base } of ranges) data.set(part.buffers[2]!.subarray(first, last), base);
        buffers.push(data);
      }
    } else if (typeof type === 'object' && type.kind === 'struct') {
      type.fields.forEach((f, i) => children.push(Vector.concat(f.type,
        parts.map(part => part.children[i]!.slice(part.offset, part.offset + part.length)))));
    } else if (typeof type === 'object' && type.kind === 'fixedSizeList') {
      children.push(Vector.concat(type.child.type, parts.map(part =>
        part.children[0]!.slice(part.offset * type.size, (part.offset + part.length) * type.size))));
    } else if (type !== 'null') {
      const width = parts[0]!.byteWidth();
      const data = new Uint8Array(length * width);
      let base = 0;
      for (const part of parts) {
        const start = part.offset * width;
        data.set(part.buffers[1]!.subarray(start, start + part.length * width), base);
        base += part.length * width;
      }
      buffers.push(data);
    }
    return makeVector(type, { length, nullCount, buffers, children });
  }

  // External buffers can have spare capacity even when the vector starts at row zero.
  // The IPC writer visits children separately, so only check this level's ranges.
  private isPacked(): boolean {
    const { type, length, buffers } = this;
    if (type === 'null') return true;
    if (typeof type === 'object' && type.kind === 'runEndEncoded') return true;
    if (typeof type === 'object' && 'typeIds' in type) {
      return buffers[0]!.length === length && (type.kind === 'sparseUnion' || buffers[1]!.length === length * 4);
    }
    if (!packedBitmap(buffers[0]!, this.nullCount ? length : 0)) return false;
    if (type === 'bool') return packedBitmap(buffers[1]!, length);
    // Non-contiguous byte views are marked as slices during validation.
    if (isByteView(type) || isListView(type)) return true;
    if (this.offsets) {
      return buffers[1]!.length === this.offsets.byteLength && Number(this.offsets[0]) === 0 &&
        Number(this.offsets[length]) === (this.children[0]?.length ?? buffers[2]!.length);
    }
    return buffers.length === 1 || buffers[1]!.length === length * this.byteWidth();
  }

  /** Rebase the physical buffers to row zero for IPC without materializing JavaScript rows. */
  compact(): Vector<T> {
    if (!this.isSlice && !this.offset && this.isPacked()) return this;
    const { type, length, nullCount, offset } = this;
    if (typeof type === 'object' && 'typeIds' in type) return combineUnions(type, [this], length);
    if (typeof type === 'object' && type.kind === 'runEndEncoded') return rebaseRuns(type, [this], length);
    const end = offset + length;
    const buffers: Uint8Array[] = [];
    const children: Vector[] = [];
    if (type !== 'null') buffers.push(nullCount ? bitmapRange(this.buffers[0]!, offset, length) : empty);
    if (type === 'bool') {
      buffers.push(bitmapRange(this.buffers[1]!, offset, length));
    } else if (isByteView(type)) {
      combineViews(buffers, [this], length);
    } else if (isListView(type)) {
      children.push(Vector.concat(type.child.type, combineListViews(type, buffers, [this], length)).compact());
    } else if (this.offsets) {
      const first = Number(this.offsets[offset]), last = Number(this.offsets[end]);
      if (!first) {
        const width = this.offsets.BYTES_PER_ELEMENT;
        buffers.push(this.buffers[1]!.subarray(offset * width, (end + 1) * width));
      } else {
        const large = this.offsets instanceof BigInt64Array;
        const offsets = large ? new BigInt64Array(length + 1) : new Int32Array(length + 1);
        for (let i = 1; i <= length; i++) {
          const value = Number(this.offsets[offset + i]) - first;
          offsets[i] = large ? BigInt(value) : value;
        }
        buffers.push(bytesOf(offsets));
      }
      if (typeof type === 'object') children.push(this.children[0]!.slice(first, last).compact());
      else buffers.push(this.buffers[2]!.subarray(first, last));
    } else if (typeof type === 'object' && type.kind === 'fixedSizeList') {
      children.push(this.children[0]!.slice(offset * type.size, end * type.size).compact());
    } else if (typeof type === 'object' && type.kind === 'struct') {
      for (const child of this.children) children.push(child.slice(offset, end).compact());
    } else if (type !== 'null') {
      const width = this.byteWidth();
      buffers.push(this.buffers[1]!.subarray(offset * width, end * width));
    }
    return makeVector(type, { length, nullCount, buffers, children });
  }

  *[Symbol.iterator](): IterableIterator<ValueOf<T> | null> {
    for (let i = 0; i < this.length; i++) yield this.get(i);
  }
  toArray(): (ValueOf<T> | null)[] {
    const values = new Array<ValueOf<T> | null>(this.length);
    for (let i = 0; i < values.length; i++) values[i] = this.get(i);
    return values;
  }
}

// Choose the hot scalar reader once per column. Keep methods on the prototype
// so a scan can reuse the same code across batches and slices.
class DenseNumericVector<T extends DataType> extends Vector<T> {
  override get(index: number): ValueOf<T> | null {
    if (!Number.isInteger(index) || index < 0 || index >= this.length) return null;
    return this.numbers![this.offset + index] as ValueOf<T>;
  }
}

class NullableNumericVector<T extends DataType> extends Vector<T> {
  override get(index: number): ValueOf<T> | null {
    if (!Number.isInteger(index) || index < 0 || index >= this.length) return null;
    const i = this.offset + index;
    return bit(this.buffers[0]!, i) ? this.numbers![i] as ValueOf<T> : null;
  }
}

class BooleanVector<T extends DataType> extends Vector<T> {
  override get(index: number): ValueOf<T> | null {
    if (!Number.isInteger(index) || index < 0 || index >= this.length) return null;
    const i = this.offset + index;
    if (this.nullCount && !bit(this.buffers[0]!, i)) return null;
    return bit(this.buffers[1]!, i) as ValueOf<T>;
  }
}

class IntervalVector<T extends DataType> extends Vector<T> {
  readonly #data = new DataView(this.buffers[1]!.buffer, this.buffers[1]!.byteOffset, this.buffers[1]!.byteLength);

  override get(index: number): ValueOf<T> | null {
    if (!this.isValid(index)) return null;
    const i = this.offset + index;
    if (typeof this.type === 'object' && this.type.kind === 'interval' && this.type.unit === 'dayTime') {
      return { days: this.#data.getInt32(i * 8, true), milliseconds: this.#data.getInt32(i * 8 + 4, true) } as ValueOf<T>;
    }
    return {
      months: this.#data.getInt32(i * 16, true), days: this.#data.getInt32(i * 16 + 4, true),
      nanoseconds: this.#data.getBigInt64(i * 16 + 8, true),
    } as ValueOf<T>;
  }
}

class ByteViewVector<T extends DataType> extends Vector<T> {
  readonly #fields = new DataView(this.buffers[1]!.buffer, this.buffers[1]!.byteOffset, this.buffers[1]!.byteLength);

  override get(index: number): ValueOf<T> | null {
    if (!this.isValid(index)) return null;
    const pos = (this.offset + index) * 16;
    const size = this.#fields.getInt32(pos, true);
    const data = this.buffers[size <= 12 ? 1 : 2 + this.#fields.getInt32(pos + 8, true)]!;
    const start = size <= 12 ? pos + 4 : this.#fields.getInt32(pos + 12, true);
    return (this.type === 'utf8View' ? decodeUtf8(data, start, start + size)
      : data.subarray(start, start + size)) as ValueOf<T>;
  }
}

class Utf8Vector<T extends DataType> extends Vector<T> {
  #reads = 0;
  #cache?: Utf8Cache | null;

  override get(index: number): ValueOf<T> | null {
    if (!Number.isInteger(index) || index < 0 || index >= this.length) { return null; }
    const i = this.offset + index;
    if (this.nullCount && !bit(this.buffers[0]!, i)) { return null; }
    const start = Number(this.offsets![i]), end = Number(this.offsets![i + 1]);
    const data = this.buffers[2]!;
    const length = end - start;
    if (length >= 4 && length <= Utf8Cache.maxLength && this.length >= 128 && this.#cache !== null) {
      // Wait for a scan, then keep the cache only if at least one in eight
      // of the first 256 probes reuses a decoded string.
      if (++this.#reads === 8) { this.#cache = new Utf8Cache(data); }
      if (this.#reads === 8 + 256 && this.#cache && this.#cache.hits < 32) this.#cache = null;
      if (this.#cache) return this.#cache.read(data, start, end) as ValueOf<T>;
    }
    return decodeUtf8(data, start, end) as ValueOf<T>;
  }
}

/** @internal */
export function makeVector<T extends DataType>(type: T, layout: Layout, offset = 0, isSlice = false): Vector<T> {
  if (physical(type)) {
    const Ctor = layout.nullCount ? NullableNumericVector : DenseNumericVector;
    return new Ctor(type, layout, offset, isSlice);
  }
  if (type === 'utf8' || type === 'largeUtf8') return new Utf8Vector(type, layout, offset, isSlice);
  if (typeof type === 'object' && type.kind === 'interval') return new IntervalVector(type, layout, offset, isSlice);
  if (isByteView(type)) return new ByteViewVector(type, layout, offset, isSlice);
  if (type === 'bool') return new BooleanVector(type, layout, offset, isSlice);
  return new Vector(type, layout, offset, isSlice);
}

function rebaseRuns<T extends DataType>(type: T, parts: readonly Vector<T>[], length: number): Vector<T> {
  if (typeof type !== 'object' || type.kind !== 'runEndEncoded') throw new TypeError('Expected run-end encoding');
  const { ends, runs } = combineRuns(type, parts, length);
  return makeVector(type, { length, nullCount: 0, buffers: [], children: [
    vectorFromArray(ends, type.fields[0].type), Vector.concat(type.fields[1].type, runs).compact(),
  ] });
}

// Rebase child offsets while retaining each selected value's original type id.
function combineUnions<T extends DataType>(type: T, parts: readonly Vector<T>[], length: number): Vector<T> {
  if (typeof type !== 'object' || !('typeIds' in type)) throw new TypeError('Expected union');
  const ids = new Uint8Array(length);
  const offsets = type.kind === 'denseUnion' ? new Int32Array(length) : undefined;
  const children = type.fields.map((): Vector[] => []);
  const counts = new Int32Array(children.length);
  const byId = unionChildById(type.typeIds);
  let base = 0;
  for (const part of parts) {
    ids.set(part.buffers[0]!.subarray(part.offset, part.offset + part.length), base);
    if (offsets) {
      const bytes = part.buffers[1]!;
      const positions = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      // Interleaved tags still advance each child independently. Keep one
      // contiguous range per child until a gap or a chunk boundary.
      const ranges = children.map(() => ({ start: 0, end: 0 }));
      const flush = (child: number) => {
        const { start, end } = ranges[child]!;
        if (end > start) children[child]!.push(part.children[child]!.slice(start, end));
      };
      for (let i = 0; i < part.length; i++) {
        const child = byId[ids[base + i]!]!;
        const pos = positions.getInt32((part.offset + i) * 4, true);
        const range = ranges[child]!;
        if (pos !== range.end) {
          flush(child);
          range.start = pos;
        }
        range.end = pos + 1;
        offsets[base + i] = counts[child]!;
        counts[child]!++;
      }
      for (let child = 0; child < children.length; child++) flush(child);
    } else {
      part.children.forEach((v, i) => children[i]!.push(v.slice(part.offset, part.offset + part.length)));
    }
    base += part.length;
  }
  return new Vector(type, { length, nullCount: 0, buffers: offsets ? [ids, bytesOf(offsets)] : [ids],
    children: children.map((parts, i) => Vector.concat(type.fields[i]!.type, parts).compact()) });
}

export function sliceBounds(length: number, start: number, end: number): [number, number] {
  function clamp(n: number) {
    n = Math.trunc(n) || 0;
    return n < 0 ? Math.max(0, length + n) : Math.min(length, n);
  }
  const first = clamp(start);
  return [first, Math.max(first, clamp(end))];
}

export function vectorFromArray<const T extends DataType>(values: Values, type: T): Vector<T>;
export function vectorFromArray<A extends Values>(values: A): Vector<InferredType<A>>;
export function vectorFromArray(values: Values, type?: DataType): Vector {
  if (!Array.isArray(values) && !(ArrayBuffer.isView(values) && 'length' in values)) throw new TypeError('Expected array or typed array');
  if (values.length > 0x7fffffff) throw new RangeError('Arrow vector exceeds int32 length');
  // Pass the first non-null value through to the byte builder. Accessors may
  // return different values if read again after inferring the column type.
  let sample: { index: number; value: unknown } | undefined;
  if (type === undefined && Array.isArray(values)) {
    for (let i = 0; i < values.length; i++) {
      const value = values[i];
      if (value != null) {
        sample = { index: i, value };
        break;
      }
    }
    if (!sample) {
      return makeVector('null', { length: values.length, nullCount: values.length, buffers: [], children: [] });
    }
    type = infer(values, sample.value);
  } else if (type === undefined) { type = infer(values); }
  else if (Array.isArray(values) && isByteView(type)) { values = values.slice(); }
  validateType(type);
  if (typeof type === 'string' && offsetWidth(type)) {
    const { valid, nullCount, offsets, data } = packBytes(values, type === 'utf8' || type === 'largeUtf8',
      offsetWidth(type) === 8, sample);
    return makeVector(type, { length: values.length, nullCount, buffers: [valid, bytesOf(offsets), data], children: [] });
  }
  return makeVector(type, build(type, values));
}

/** Adopt packed UTF-8 offsets, payload and validity bits without copying them. */
export function vectorFromUtf8(input: {
  valueOffsets: Int32Array; data: Uint8Array; nullBitmap?: Uint8Array; length?: number; nullCount?: number;
}): Vector<'utf8'> {
  const { valueOffsets, data, nullBitmap = empty, length = valueOffsets.length - 1 } = input;
  if (!(valueOffsets instanceof Int32Array) || !(data instanceof Uint8Array) || !(nullBitmap instanceof Uint8Array) ||
      !Number.isInteger(length) || length < 0 || length >= valueOffsets.length ||
      (nullBitmap.length && nullBitmap.length * 8 < length)) throw new RangeError('Invalid packed UTF-8 buffers');
  let previous = 0;
  for (let i = 0; i <= length; i++) {
    const offset = valueOffsets[i]!;
    if (offset < previous || offset > data.length) throw new RangeError('Invalid UTF-8 offset');
    previous = offset;
  }
  const nullCount = nullBitmap.length ? length - countValid(nullBitmap, 0, length) : 0;
  if (input.nullCount !== undefined && input.nullCount !== nullCount) throw new RangeError('Invalid UTF-8 null count');
  return makeVector('utf8', {
    length, nullCount, children: [],
    buffers: [nullBitmap.subarray(0, Math.ceil(length / 8)), bytesOf(valueOffsets.subarray(0, length + 1)), data.subarray(0, previous)],
  });
}

/** Physical buffers for a zero-offset column. All input views remain caller-owned. */
export interface VectorBuffers {
  length: number;
  nullCount?: number;
  nullBitmap?: Uint8Array;
  data?: ArrayBufferView;
  /** For utf8View and binaryView, data contains 16-byte views indexing these payload buffers. */
  dataBuffers?: readonly Uint8Array[];
  valueOffsets?: ArrayBufferView;
  /** ListView and LargeListView store one size beside each offset. */
  valueSizes?: ArrayBufferView;
  typeIds?: Int8Array | Uint8Array;
  children?: readonly Vector[];
}

// A map key can itself be run-end encoded. Inspect only the physical runs
// intersecting the supplied entry slice, even for very long repeated keys.
function hasNullKey(keys: Vector, first: number, end: number): boolean {
  if (first >= end) return false;
  if (typeof keys.type === 'object' && keys.type.kind === 'runEndEncoded') {
    const ends = keys.children[0]!;
    return hasNullKey(keys.children[1]!, runIndex(ends, keys.offset + first), runIndex(ends, keys.offset + end - 1) + 1);
  }
  return keys.nullCount > 0 && keys.slice(first, end).nullCount > 0;
}

/** Wrap an existing Arrow column without converting values through JS rows. */
export function vectorFromBuffers<const T extends DataType>(type: T, input: VectorBuffers): Vector<T> {
  validateType(type);
  const { length, nullBitmap, data, dataBuffers, valueOffsets, valueSizes, typeIds } = input;
  // Keep the validated child order even when a builder reuses its scratch array.
  const children = input.children?.slice() ?? [];
  if (valueSizes !== undefined && !isListView(type)) throw new TypeError('Expected a list view vector');
  if (dataBuffers !== undefined && !isByteView(type)) throw new TypeError('Expected a byte view vector');
  if (!Number.isInteger(length) || length < 0 || length > 0x7fffffff) throw new RangeError('Invalid vector length');
  if (nullBitmap && nullBitmap.byteLength < Math.ceil(length / 8)) throw new RangeError('Short validity bitmap');
  const nullCount = type === 'null' ? length : nullBitmap ? length - countValid(nullBitmap, 0, length) : 0;
  if (input.nullCount !== undefined && input.nullCount !== nullCount) throw new RangeError('Inconsistent null count');
  const buffers: Uint8Array[] = [];
  function add(bytes: ArrayBufferView | undefined, minimum: number) {
    if (!bytes || bytes.byteLength < minimum) throw new RangeError('Missing or short Arrow buffer');
    buffers.push(bytesOf(bytes));
  }
  if (typeof type === 'object' && type.kind === 'runEndEncoded') {
    if (nullBitmap || data || valueOffsets) throw new TypeError('Run-end vectors use only child arrays');
  } else if (typeof type === 'object' && 'typeIds' in type) {
    if (nullCount || nullBitmap) throw new TypeError('Union validity belongs to its children');
    add(typeIds, length);
    if (type.kind === 'denseUnion') add(valueOffsets, length * 4);
  } else if (type !== 'null') {
    add(nullBitmap ?? empty, nullCount || nullBitmap ? Math.ceil(length / 8) : 0);
    const width = offsetWidth(type);
    if (width) add(valueOffsets, (length + 1) * width);
    const numeric = physical(type);
    if (numeric) add(data, length * numericArrays[numeric].BYTES_PER_ELEMENT);
    else if (type === 'bool') add(data, Math.ceil(length / 8));
    else if (type === 'float16') add(data, 2 * length);
    else if (isListView(type)) {
      add(valueOffsets, length * listViewWidth(type));
      add(valueSizes, length * listViewWidth(type));
    } else if (isByteView(type)) {
      add(data, 16 * length);
      for (const bytes of dataBuffers ?? []) {
        if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected Uint8Array view payload');
        buffers.push(bytes);
      }
    } else if (typeof type === 'string') add(data, 0);
    else if (type.kind === 'fixedSizeBinary') add(data, length * type.byteWidth);
    else if (type.kind === 'interval') add(data, length * intervalWidths[type.unit]);
    else if (type.kind === 'decimal') add(data, length * (type.bitWidth / 8));
  }
  const fields = typeof type === 'object' ? ('fields' in type ? type.fields : 'child' in type ? [type.child] : []) : [];
  if (fields.length !== children.length || fields.some((f, i) => !equal(f.type, children[i]!.type))) {
    throw new TypeError('Arrow child type mismatch');
  }
  if (typeof type === 'object') {
    if (type.kind === 'runEndEncoded') validateRuns(type, length, children[0]!, children[1]!);
    if ((type.kind === 'struct' || type.kind === 'sparseUnion') && children.some(c => c.length !== length)) {
      throw new RangeError('Arrow child length mismatch');
    }
    if (type.kind === 'fixedSizeList' && children[0]!.length !== length * type.size) throw new RangeError('Arrow list length mismatch');
    if ('typeIds' in type) {
      const layout = unionLayout(type.typeIds, length, buffers, children);
      if (layout === 'invalid') throw new RangeError('Invalid Arrow union offset or type id');
      return makeVector(type, { length, nullCount, buffers, children }, 0, layout === 'view');
    }
    if (type.kind === 'map') {
      const entries = children[0]!;
      if (entries.nullCount) throw new TypeError('Null Arrow map entry');
      const keys = entries.children[0]!;
      if (hasNullKey(keys, entries.offset, entries.offset + entries.length)) {
        throw new TypeError('Null Arrow map key');
      }
    }
  }
  const rebase = isListView(type) ? !validateListView(type, buffers, length, children[0]!.length) :
    isByteView(type) && !validateViews(buffers, length);
  const result = makeVector(type, { length, nullCount, buffers, children }, 0, rebase);
  if (offsetWidth(type)) {
    const limit = children[0]?.length ?? data!.byteLength;
    let last = 0;
    for (let i = 0; i <= length; ++i) {
      const end = result.valueOffset(i);
      if (end < last || end > limit) throw new RangeError('Invalid Arrow value offsets');
      last = end;
    }
  }
  if (typeIds) throw new TypeError('Expected union vector');
  return result;
}
