export declare const numericArrays: {
    readonly int8: Int8ArrayConstructor;
    readonly uint8: Uint8ArrayConstructor;
    readonly int16: Int16ArrayConstructor;
    readonly uint16: Uint16ArrayConstructor;
    readonly int32: Int32ArrayConstructor;
    readonly uint32: Uint32ArrayConstructor;
    readonly int64: BigInt64ArrayConstructor;
    readonly uint64: BigUint64ArrayConstructor;
    readonly float32: Float32ArrayConstructor;
    readonly float64: Float64ArrayConstructor;
};
export type NumericType = keyof typeof numericArrays;
export type TypedArray = Int8Array | Uint8Array | Int16Array | Uint16Array | Int32Array | Uint32Array | Float32Array | Float64Array | BigInt64Array | BigUint64Array;
export type Primitive = NumericType | 'float16' | 'null' | 'bool' | 'date32' | 'date64' | 'utf8' | 'largeUtf8' | 'utf8View' | 'binary' | 'largeBinary' | 'binaryView';
export type TimeUnit = 's' | 'ms' | 'us' | 'ns';
export declare const intervalUnits: readonly ["yearMonth", "dayTime", "monthDayNano"];
export type IntervalUnit = typeof intervalUnits[number];
export declare const intervalWidths: {
    readonly yearMonth: 4;
    readonly dayTime: 8;
    readonly monthDayNano: 16;
};
export type RunEndType = 'int16' | 'int32' | 'int64';
export type DataType = Primitive | {
    readonly kind: 'timestamp';
    readonly unit: TimeUnit;
    readonly timezone?: string;
} | {
    readonly kind: 'time';
    readonly unit: TimeUnit;
} | {
    readonly kind: 'duration';
    readonly unit: TimeUnit;
} | {
    readonly kind: 'interval';
    readonly unit: IntervalUnit;
} | {
    readonly kind: 'decimal';
    readonly precision: number;
    readonly scale: number;
    readonly bitWidth: 32 | 64 | 128 | 256;
} | {
    readonly kind: 'fixedSizeBinary';
    readonly byteWidth: number;
} | {
    readonly kind: 'list' | 'largeList';
    readonly child: Field;
} | {
    readonly kind: 'listView' | 'largeListView';
    readonly child: Field;
} | {
    readonly kind: 'runEndEncoded';
    readonly fields: readonly [Field, Field];
} | {
    readonly kind: 'fixedSizeList';
    readonly child: Field;
    readonly size: number;
} | {
    readonly kind: 'map';
    readonly child: Field;
    readonly keysSorted: boolean;
} | {
    readonly kind: 'denseUnion' | 'sparseUnion';
    readonly fields: readonly Field[];
    readonly typeIds: readonly number[];
} | {
    readonly kind: 'struct';
    readonly fields: readonly Field[];
};
type ChildValue = string | number | boolean | bigint | Uint8Array | readonly unknown[] | Record<string, unknown>;
type FixedName<Name extends string, All extends string = Name> = Name extends unknown ? [All] extends [Name] ? Record<never, never> extends Record<Name, unknown> ? never : Name : never : never;
type FixedSuffix<Names extends readonly string[], Found extends string = never> = Names extends readonly [...infer Rest extends string[], infer Last extends string] ? FixedSuffix<Rest, Found | FixedName<Last>> : Found;
export type FixedColumns<Names extends readonly string[]> = {
    [I in keyof Names & `${number}`]: FixedName<Names[I]>;
}[keyof Names & `${number}`] | (number extends Names['length'] ? FixedSuffix<Names> : never);
type FixedNames<Fields extends readonly Field[]> = FixedColumns<{
    [I in keyof Fields]: Fields[I]['name'];
}>;
type StructRow<Fields extends readonly Field[]> = {
    [F in Fields[number] as F['name']]: ValueOf<F['type']> | null;
};
type WithFixedKeys<Row, Keys> = keyof Row extends Keys ? Row : Partial<Row> & Pick<Row, keyof Row & Keys>;
type StructValue<Fields extends readonly Field[]> = Fields extends unknown ? string extends Fields[number]['name'] ? Record<string, unknown> : WithFixedKeys<StructRow<Fields>, FixedNames<Fields>> : never;
export type ValueOf<T extends DataType> = T extends 'null' ? null : T extends 'bool' ? boolean : T extends 'utf8' | 'largeUtf8' | 'utf8View' ? string : T extends 'binary' | 'largeBinary' | 'binaryView' | {
    kind: 'fixedSizeBinary';
} ? Uint8Array : T extends 'int64' | 'uint64' | 'date64' | {
    kind: 'timestamp' | 'duration' | 'decimal';
} ? bigint : T extends {
    kind: 'time';
    unit: infer U;
} ? U extends 's' | 'ms' ? number : bigint : T extends {
    kind: 'interval';
    unit: infer U;
} ? U extends 'yearMonth' ? number : U extends 'dayTime' ? {
    days: number;
    milliseconds: number;
} : {
    months: number;
    days: number;
    nanoseconds: bigint;
} : T extends {
    kind: 'map';
} ? readonly (readonly [unknown, unknown])[] : T extends {
    kind: 'list' | 'largeList' | 'fixedSizeList' | 'listView' | 'largeListView';
    child: Field<infer C>;
} ? DataType extends C ? readonly unknown[] : readonly (ValueOf<C> | null)[] : T extends {
    kind: 'runEndEncoded';
    fields: readonly [Field, Field<infer C>];
} ? DataType extends C ? ChildValue : ValueOf<C> : T extends {
    kind: 'denseUnion' | 'sparseUnion';
} ? ChildValue : T extends {
    kind: 'struct';
    fields: infer Fields extends readonly Field[];
} ? StructValue<Fields> : number;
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
export declare function checkMetadata(metadata: Metadata): void;
export declare function field<const T extends DataType, Name extends string = string>(name: Name, type: T, nullable?: boolean, metadata?: Metadata): Field<T, Name>;
export declare function fieldIndex(s: Schema, name: string): number;
export declare function schema<const Fields extends readonly Field[]>(fields: Fields, metadata?: Metadata): Schema<readonly [...Fields]>;
export declare function timestamp<const U extends TimeUnit>(unit: U, timezone?: string): {
    readonly kind: 'timestamp';
    readonly unit: U;
    readonly timezone?: string;
};
export declare function interval<const U extends IntervalUnit>(unit: U): {
    readonly kind: "interval";
    readonly unit: U;
};
export declare function decimal(precision: number, scale?: number, bitWidth?: 32 | 64 | 128 | 256): {
    readonly kind: "decimal";
    readonly precision: number;
    readonly scale: number;
    readonly bitWidth: 32 | 64 | 128 | 256;
};
export declare function list<const T extends DataType>(type: T, nullable?: boolean): {
    readonly kind: "list";
    readonly child: Field<T, "item">;
};
export declare function largeList<const T extends DataType>(type: T, nullable?: boolean): {
    readonly kind: "largeList";
    readonly child: Field<T, "item">;
};
export declare function listView<const T extends DataType>(type: T, nullable?: boolean): {
    readonly kind: "listView";
    readonly child: Field<T, "item">;
};
export declare function largeListView<const T extends DataType>(type: T, nullable?: boolean): {
    readonly kind: "largeListView";
    readonly child: Field<T, "item">;
};
export declare function runEndEncoded<const R extends RunEndType, const T extends DataType>(runEnds: R, values: T): {
    readonly kind: "runEndEncoded";
    readonly fields: readonly [Field<R, "run_ends">, Field<T, "values">];
};
export declare function fixedSizeList<const T extends DataType>(type: T, size: number, nullable?: boolean): {
    readonly kind: "fixedSizeList";
    readonly child: Field<T, "item">;
    readonly size: number;
};
export declare function mapType(key: DataType, value: DataType, keysSorted?: boolean): {
    readonly kind: "map";
    readonly child: Field<{
        readonly kind: "struct";
        readonly fields: readonly [Field<DataType, "key">, Field<DataType, "value">];
    }, "entries">;
    readonly keysSorted: boolean;
};
export declare function union(kind: 'denseUnion' | 'sparseUnion', fields: readonly Field[], typeIds?: number[]): {
    kind: "denseUnion" | "sparseUnion";
    fields: readonly Field<DataType, string>[];
    typeIds: number[];
};
export declare function struct<const Fields extends readonly Field[]>(fields: Fields): {
    readonly kind: "struct";
    readonly fields: readonly [...Fields];
};
export declare const units: readonly ["s", "ms", "us", "ns"];
export declare function offsetWidth(type: DataType): 0 | 4 | 8;
export declare function validateType(type: DataType): void;
export declare function equal(a: unknown, b: unknown): boolean;
export declare function physical(type: DataType): NumericType | undefined;
export {};
