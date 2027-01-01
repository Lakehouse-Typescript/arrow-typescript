export const numericArrays = {
  int8: Int8Array, uint8: Uint8Array, int16: Int16Array, uint16: Uint16Array,
  int32: Int32Array, uint32: Uint32Array, int64: BigInt64Array, uint64: BigUint64Array,
  float32: Float32Array, float64: Float64Array,
} as const;

export type NumericType = keyof typeof numericArrays;
export type TypedArray = Int8Array | Uint8Array | Int16Array | Uint16Array | Int32Array | Uint32Array
  | Float32Array | Float64Array | BigInt64Array | BigUint64Array;
export type Primitive = NumericType | 'float16' | 'null' | 'bool' | 'date32' | 'date64'
  | 'utf8' | 'largeUtf8' | 'utf8View' | 'binary' | 'largeBinary' | 'binaryView';
export type TimeUnit = 's' | 'ms' | 'us' | 'ns';
// Ordered by the IntervalUnit enum in Arrow's Schema.fbs.
export const intervalUnits = ['yearMonth', 'dayTime', 'monthDayNano'] as const;
export type IntervalUnit = typeof intervalUnits[number];
export const intervalWidths = { yearMonth: 4, dayTime: 8, monthDayNano: 16 } as const;
export type RunEndType = 'int16' | 'int32' | 'int64';
export type DataType = Primitive
  | { readonly kind: 'timestamp'; readonly unit: TimeUnit; readonly timezone?: string }
  | { readonly kind: 'time'; readonly unit: TimeUnit }
  | { readonly kind: 'duration'; readonly unit: TimeUnit }
  | { readonly kind: 'interval'; readonly unit: IntervalUnit }
  | { readonly kind: 'decimal'; readonly precision: number; readonly scale: number; readonly bitWidth: 32 | 64 | 128 | 256 }
  | { readonly kind: 'fixedSizeBinary'; readonly byteWidth: number }
  | { readonly kind: 'list' | 'largeList'; readonly child: Field }
  | { readonly kind: 'listView' | 'largeListView'; readonly child: Field }
  | { readonly kind: 'runEndEncoded'; readonly fields: readonly [Field, Field] }
  | { readonly kind: 'fixedSizeList'; readonly child: Field; readonly size: number }
  | { readonly kind: 'map'; readonly child: Field; readonly keysSorted: boolean }
  | { readonly kind: 'denseUnion' | 'sparseUnion'; readonly fields: readonly Field[]; readonly typeIds: readonly number[] }
  | { readonly kind: 'struct'; readonly fields: readonly Field[] };

type ChildValue = string | number | boolean | bigint | Uint8Array | readonly unknown[] | Record<string, unknown>;
// A field with a union name supplies one key at runtime. Check each tuple slot
// before combining its name with the other columns.
// A string or template index signature also accepts an empty object.
type FixedName<Name extends string, All extends string = Name> =
  Name extends unknown
    ? [All] extends [Name]
      ? Record<never, never> extends Record<Name, unknown> ? never : Name
      : never
    : never;
// Tuple indices identify the prefix. A fixed suffix follows a variable number of names.
type FixedSuffix<Names extends readonly string[], Found extends string = never> =
  Names extends readonly [...infer Rest extends string[], infer Last extends string]
    ? FixedSuffix<Rest, Found | FixedName<Last>> : Found;

export type FixedColumns<Names extends readonly string[]> = {
  [I in keyof Names & `${number}`]: FixedName<Names[I]>
}[keyof Names & `${number}`] | (number extends Names['length'] ? FixedSuffix<Names> : never);

type FixedNames<Fields extends readonly Field[]> = FixedColumns<{
  [I in keyof Fields]: Fields[I]['name']
}>;
type StructRow<Fields extends readonly Field[]> = {
  [F in Fields[number] as F['name']]: ValueOf<F['type']> | null
};
type WithFixedKeys<Row, Keys> =
  keyof Row extends Keys ? Row : Partial<Row> & Pick<Row, keyof Row & Keys>;

// Distribute over alternative tuples so each keeps its own shape.
type StructValue<Fields extends readonly Field[]> = Fields extends unknown ?
  string extends Fields[number]['name'] ? Record<string, unknown> :
  WithFixedKeys<StructRow<Fields>, FixedNames<Fields>> : never;

export type ValueOf<T extends DataType> =
  T extends 'null' ? null :
  T extends 'bool' ? boolean :
  T extends 'utf8' | 'largeUtf8' | 'utf8View' ? string :
  T extends 'binary' | 'largeBinary' | 'binaryView' | { kind: 'fixedSizeBinary' } ? Uint8Array :
  T extends 'int64' | 'uint64' | 'date64' | { kind: 'timestamp' | 'duration' | 'decimal' } ? bigint :
  T extends { kind: 'time'; unit: infer U } ? U extends 's' | 'ms' ? number : bigint :
  T extends { kind: 'interval'; unit: infer U } ? U extends 'yearMonth' ? number :
    U extends 'dayTime' ? { days: number; milliseconds: number } :
    { months: number; days: number; nanoseconds: bigint } :
  T extends { kind: 'map' } ? readonly (readonly [unknown, unknown])[] :
  T extends { kind: 'list' | 'largeList' | 'fixedSizeList' | 'listView' | 'largeListView'; child: Field<infer C> } ?
    DataType extends C ? readonly unknown[] : readonly (ValueOf<C> | null)[] :
  T extends { kind: 'runEndEncoded'; fields: readonly [Field, Field<infer C>] } ?
    DataType extends C ? ChildValue : ValueOf<C> :
  T extends { kind: 'denseUnion' | 'sparseUnion' } ? ChildValue :
  T extends { kind: 'struct'; fields: infer Fields extends readonly Field[] } ? StructValue<Fields> : number;

export type Metadata = Readonly<Record<string, string>>;
export interface Field<T extends DataType = DataType, Name extends string = string> {
  readonly name: Name;
  readonly type: T;
  readonly nullable: boolean;
  readonly metadata: Metadata;
}
export interface Schema<Fields extends readonly Field[] = readonly Field[]> {
  readonly fields: Fields;
  readonly metadata: Metadata;
}

export function checkMetadata(metadata: Metadata): void {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) ||
      (Object.getPrototypeOf(metadata) !== Object.prototype && Object.getPrototypeOf(metadata) !== null) ||
      Object.values(metadata).some(value => typeof value !== 'string')) {
    throw new TypeError('Arrow metadata must be a string record');
  }
}

function validateField(f: Field) {
  if (typeof f.name !== 'string' || typeof f.nullable !== 'boolean') throw new TypeError('Invalid Arrow field');
  checkMetadata(f.metadata);
  validateType(f.type);
}

export function field<const T extends DataType, Name extends string = string>(
  name: Name, type: T, nullable = true, metadata: Metadata = {},
): Field<T, Name> {
  const result = { name, type, nullable, metadata };
  validateField(result);
  return result;
}

// Keep the index built during validation for wide schemas. Small and
// caller-supplied schemas can use a direct scan without a retained map.
const wideFields = new WeakMap<Schema, Map<string, number>>();
const indexWidth = 32;

export function fieldIndex(s: Schema, name: string): number {
  if (s.fields.length >= indexWidth) {
    const positions = wideFields.get(s);
    if (positions) return positions.get(name) ?? -1;
  }
  return s.fields.findIndex(f => f.name === name);
}

export function schema<const Fields extends readonly Field[]>(
  fields: Fields, metadata: Metadata = {},
): Schema<readonly [...Fields]> {
  checkMetadata(metadata);
  const names = new Map<string, number>();
  for (const f of fields) {
    if (names.has(f.name)) throw new TypeError('Duplicate field: ' + f.name);
    names.set(f.name, names.size);
    validateField(f);
  }
  const result: Schema<readonly [...Fields]> = { fields: [...fields], metadata };
  if (fields.length >= indexWidth) wideFields.set(result, names);
  return result;
}

export function timestamp<const U extends TimeUnit>(unit: U, timezone?: string): {
  readonly kind: 'timestamp'; readonly unit: U; readonly timezone?: string;
} {
  if (!units.includes(unit) || (timezone !== undefined && typeof timezone !== 'string')) throw new TypeError('Invalid timestamp');
  return { kind: 'timestamp', unit, ...(timezone === undefined ? {} : { timezone }) } as const;
}
export function interval<const U extends IntervalUnit>(unit: U) {
  const type = { kind: 'interval', unit } as const;
  validateType(type);
  return type;
}
export function decimal(precision: number, scale = 0, bitWidth: 32 | 64 | 128 | 256 = 128) {
  const type = { kind: 'decimal', precision, scale, bitWidth } as const;
  validateType(type);
  return type;
}
export function list<const T extends DataType>(type: T, nullable = true) {
  return { kind: 'list', child: field('item', type, nullable) } as const;
}
export function largeList<const T extends DataType>(type: T, nullable = true) {
  return { kind: 'largeList', child: field('item', type, nullable) } as const;
}
export function listView<const T extends DataType>(type: T, nullable = true) {
  return { kind: 'listView', child: field('item', type, nullable) } as const;
}
export function largeListView<const T extends DataType>(type: T, nullable = true) {
  return { kind: 'largeListView', child: field('item', type, nullable) } as const;
}
export function runEndEncoded<const R extends RunEndType, const T extends DataType>(runEnds: R, values: T) {
  const type = { kind: 'runEndEncoded', fields: [field('run_ends', runEnds, false), field('values', values)] } as const;
  validateType(type);
  return type;
}
export function fixedSizeList<const T extends DataType>(type: T, size: number, nullable = true) {
  const result = { kind: 'fixedSizeList', child: field('item', type, nullable), size } as const;
  validateType(result);
  return result;
}
export function mapType(key: DataType, value: DataType, keysSorted = false) {
  const entries = struct([field('key', key, false), field('value', value)]);
  return { kind: 'map', child: field('entries', entries, false), keysSorted } as const;
}
export function union(kind: 'denseUnion' | 'sparseUnion', fields: readonly Field[], typeIds = fields.map((_, i) => i)) {
  const result = { kind, fields, typeIds };
  validateType(result);
  return result;
}

export function struct<const Fields extends readonly Field[]>(fields: Fields) {
  return { kind: 'struct', fields: schema(fields).fields } as const;
}

export const units = ['s', 'ms', 'us', 'ns'] as const;

export function offsetWidth(type: DataType): 0 | 4 | 8 {
  if (typeof type === 'string') {
    if (type === 'largeBinary' || type === 'largeUtf8') return 8;
    return type === 'binary' || type === 'utf8' ? 4 : 0;
  }
  if (type.kind === 'largeList') return 8;
  return type.kind === 'list' || type.kind === 'map' ? 4 : 0;
}

export function validateType(type: DataType): void {
  if (typeof type === 'string') {
    if (Object.hasOwn(numericArrays, type) || ['null', 'bool', 'float16', 'date32', 'date64',
      'utf8', 'binary', 'largeUtf8', 'largeBinary', 'utf8View', 'binaryView'].includes(type)) return;
  } else if (type) {
    switch (type.kind) {
      case 'list': case 'largeList': case 'listView': case 'largeListView': validateField(type.child); return;
      case 'runEndEncoded': {
        const [ends, values] = type.fields;
        if (type.fields.length !== 2 || ends.name !== 'run_ends' || ends.nullable || values.name !== 'values' ||
            (ends.type !== 'int16' && ends.type !== 'int32' && ends.type !== 'int64')) {
          throw new TypeError('Invalid Arrow run-end fields');
        }
        validateField(ends);
        validateField(values);
        return;
      }
      case 'fixedSizeList':
        if (!Number.isInteger(type.size) || type.size < 0 || type.size > 0x7fffffff) throw new RangeError('Invalid list size');
        validateField(type.child);
        return;
      case 'map': {
        const entry = type.child.type;
        if (type.child.nullable || typeof entry !== 'object' || entry.kind !== 'struct' ||
            entry.fields.length !== 2 || entry.fields[0]!.nullable) throw new TypeError('Invalid Arrow map entries');
        if (typeof type.keysSorted !== 'boolean') throw new TypeError('Invalid map ordering flag');
        validateField(type.child);
        return;
      }
      case 'denseUnion': case 'sparseUnion':
        if (type.typeIds.length !== type.fields.length || new Set(type.typeIds).size !== type.fields.length ||
            type.typeIds.some(id => !Number.isInteger(id) || id < 0 || id > 127)) throw new RangeError('Invalid union type ids');
        type.fields.forEach(validateField);
        return;
      case 'struct': schema(type.fields); return;
      case 'decimal':
        if (![32, 64, 128, 256].includes(type.bitWidth) || !Number.isInteger(type.precision) ||
            type.precision < 1 || type.precision > ({ 32: 9, 64: 18, 128: 38, 256: 76 }[type.bitWidth]) ||
            !Number.isInteger(type.scale) || (type.scale | 0) !== type.scale) throw new RangeError('Invalid Arrow decimal');
        return;
      case 'fixedSizeBinary':
        if (!Number.isInteger(type.byteWidth) || type.byteWidth < 1 || type.byteWidth > 0x7fffffff) {
          throw new RangeError('Invalid binary byte width');
        }
        return;
      case 'interval':
        if (!intervalUnits.includes(type.unit)) throw new TypeError('Invalid interval unit');
        return;
      case 'timestamp': case 'time': case 'duration':
        if (type.kind === 'timestamp' && type.timezone !== undefined && typeof type.timezone !== 'string') throw new TypeError('Invalid timezone');
        if (!units.includes(type.unit)) throw new TypeError('Invalid time unit');
        return;
    }
  }
  throw new TypeError('Unsupported Arrow data type: ' + String(type));
}

// Object key order carries no meaning for metadata. Array order defines the schema.
export function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k =>
    Object.hasOwn(b, k) && equal(Reflect.get(a, k), Reflect.get(b, k)));
}

export function physical(type: DataType): NumericType | undefined {
  if (typeof type === 'string') {
    if (type === 'date32') return 'int32';
    if (type === 'date64') return 'int64';
    return Object.hasOwn(numericArrays, type) ? type as NumericType : undefined;
  }
  if (type.kind === 'time') return type.unit === 'ms' || type.unit === 's' ? 'int32' : 'int64';
  if (type.kind === 'interval' && type.unit === 'yearMonth') return 'int32';
  if (type.kind === 'timestamp' || type.kind === 'duration') return 'int64';
}
