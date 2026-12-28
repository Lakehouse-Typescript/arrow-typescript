import { numericArrays, type DataType, type NumericType, type TypedArray, type ValueOf } from './schema.js';
export type Values = readonly unknown[] | TypedArray;
type InferredType<A extends Values> = A extends TypedArray ? {
    [K in NumericType]: A[typeof Symbol.toStringTag] extends InstanceType<(typeof numericArrays)[K]>[typeof Symbol.toStringTag] ? K : never;
}[NumericType] : A extends readonly (null | undefined)[] ? 'null' : A extends readonly (number | null | undefined)[] ? 'float64' : A extends readonly (bigint | null | undefined)[] ? 'int64' : A extends readonly (boolean | null | undefined)[] ? 'bool' : A extends readonly (string | null | undefined)[] ? 'utf8' : A extends readonly (Uint8Array | null | undefined)[] ? 'binary' : DataType;
export declare function bytesOf(array: ArrayBufferView): Uint8Array;
export declare function property(row: unknown, name: string): unknown;
export declare function isRow(value: unknown): value is Record<string, unknown>;
export interface Layout {
    deferred?: true;
    length: number;
    nullCount: number;
    buffers: readonly Uint8Array[];
    children: readonly Vector[];
}
export declare class Vector<T extends DataType = DataType> implements Iterable<ValueOf<T> | null> {
    readonly length: number;
    readonly nullCount: number;
    private readonly layout;
    get buffers(): readonly Uint8Array[];
    get children(): readonly Vector[];
    protected readonly numbers?: TypedArray;
    protected readonly offsets?: Int32Array | BigInt64Array;
    private readonly listRange?;
    readonly type: T;
    readonly offset: number;
    readonly isSlice: boolean;
    /** @internal */
    constructor(type: T, layout: Layout, offset?: number, isSlice?: boolean);
    /** Byte or child position at a variable-width value boundary. */
    valueOffset(index: number): number;
    /** Physical child and row selected by a union type id. */
    unionEntry(index: number): {
        child: number;
        row: number;
    };
    /** A ListView's independent offset and size in its child vector. */
    listViewRange(index: number): {
        start: number;
        size: number;
    };
    isValid(index: number): boolean;
    get(index: number): ValueOf<T> | null;
    protected static inputValue(vector: Vector, index: number): unknown;
    private value;
    slice(start?: number, end?: number): Vector<T>;
    private byteWidth;
    /** Combine column buffers directly, including sliced chunks and offset-based child arrays. */
    static concat<T extends DataType>(type: T, parts: readonly Vector<T>[]): Vector<T>;
    private isPacked;
    /** Rebase the physical buffers to row zero for IPC without materializing JavaScript rows. */
    compact(): Vector<T>;
    [Symbol.iterator](): IterableIterator<ValueOf<T> | null>;
    toArray(): (ValueOf<T> | null)[];
}
/** @internal */
export declare function makeVector<T extends DataType>(type: T, layout: Layout, offset?: number, isSlice?: boolean): Vector<T>;
export declare function sliceBounds(length: number, start: number, end: number): [number, number];
export declare function vectorFromArray<const T extends DataType>(values: Values, type: T): Vector<T>;
export declare function vectorFromArray<A extends Values>(values: A): Vector<InferredType<A>>;
/** Adopt packed UTF-8 offsets, payload and validity bits without copying them. */
export declare function vectorFromUtf8(input: {
    valueOffsets: Int32Array;
    data: Uint8Array;
    nullBitmap?: Uint8Array;
    length?: number;
    nullCount?: number;
}): Vector<'utf8'>;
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
/** Wrap an existing Arrow column without converting values through JS rows. */
export declare function vectorFromBuffers<const T extends DataType>(type: T, input: VectorBuffers): Vector<T>;
export {};
