import {
  field,
  list,
  numericArrays,
  struct,
  type DataType,
  type NumericType,
  type TypedArray,
} from './schema.js';

export type Values = readonly unknown[] | TypedArray;

export function bytesOf(array: ArrayBufferView): Uint8Array {
  return new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
}

export function infer(values: Values, sample?: unknown): DataType {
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

export function numericValues(type: NumericType, values: Values): TypedArray {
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

export function intervalInt(value: unknown, name: string): number {
  if (typeof value !== 'number') throw new TypeError('Expected number for interval ' + name);
  if ((value | 0) !== value) throw new RangeError('Value out of range for interval ' + name);
  return value;
}

export function offsetsFor(lengths: readonly number[], width: number): Int32Array | BigInt64Array {
  const offsets = width === 8 ? new BigInt64Array(lengths.length + 1) : new Int32Array(lengths.length + 1);
  let total = 0;
  for (let i = 0; i < lengths.length; ++i) {
    total += lengths[i]!;
    if (!Number.isSafeInteger(total) || (width !== 8 && total > 0x7fffffff)) throw new RangeError('Arrow offset exceeds range');
    offsets[i + 1] = width === 8 ? BigInt(total) : total;
  }
  return offsets;
}
