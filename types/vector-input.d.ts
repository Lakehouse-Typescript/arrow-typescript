import { type DataType, type NumericType, type TypedArray } from './schema.js';
export type Values = readonly unknown[] | TypedArray;
export declare function bytesOf(array: ArrayBufferView): Uint8Array;
export declare function infer(values: Values, sample?: unknown): DataType;
export declare function property(row: unknown, name: string): unknown;
export declare function isRow(value: unknown): value is Record<string, unknown>;
export declare function numericValues(type: NumericType, values: Values): TypedArray;
export declare function intervalInt(value: unknown, name: string): number;
export declare function offsetsFor(lengths: readonly number[], width: number): Int32Array | BigInt64Array;
