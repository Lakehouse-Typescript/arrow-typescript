import { type DataType, type FixedColumns, type Metadata, type Schema, type ValueOf } from './schema.js';
import { Vector, type InferredType, type Values } from './vector.js';
export type Row = Record<string, unknown>;
export type Columns = Readonly<Record<string, Values | Vector>>;
/** Row values of a concrete Arrow schema, including nullable columns. */
export type RowOf<S extends Schema> = ValueOf<{
    kind: 'struct';
    fields: S['fields'];
}>;
type ColumnValue<C> = C extends Vector<infer T> ? ValueOf<T> | null : C extends Values ? DataType extends InferredType<C> ? unknown : ValueOf<InferredType<C>> | null : unknown;
type RequiredKeys<T> = {
    [K in keyof T]-?: Record<never, never> extends Pick<T, K> ? never : K;
}[keyof T];
type WithKeys<T, K> = keyof T extends K ? T : Pick<T, keyof T & K> & Partial<T>;
type ArrayRow<C extends Columns> = C extends unknown ? WithKeys<{
    -readonly [K in keyof C as K extends string | number ? `${K}` : never]: ColumnValue<C[K]>;
}, `${RequiredKeys<C> & (string | number)}`> : never;
type RowKeys<R> = R extends unknown ? keyof R & string : never;
type Cell<R, K> = R extends unknown ? K extends keyof R ? R[K] : null : never;
type TupleKeys<Rows extends readonly Row[]> = number extends Rows['length'] ? never : {
    [I in keyof Rows]: RequiredKeys<Rows[I]>;
}[number];
type RowsValue<Rows extends readonly Row[]> = Rows extends unknown ? WithKeys<{
    [K in RowKeys<Rows[number]>]: ColumnValue<readonly Cell<Rows[number], K>[]>;
}, TupleKeys<Rows>> : never;
/** A tuple selects its fixed keys. Each name chosen at runtime may be absent. */
export type ProjectedRow<R extends Row, Names extends readonly string[]> = R extends unknown ? Names extends unknown ? Pick<R, keyof R & FixedColumns<Names>> & Partial<Pick<R, keyof R & Names[number]>> : never : never;
export declare class RecordBatch<R extends Row = Row> implements Iterable<R> {
    readonly numCols: number;
    readonly schema: Schema;
    readonly columns: readonly Vector[];
    readonly numRows: number;
    readonly metadata: Metadata;
    constructor(schema: Schema, columns: readonly Vector[], numRows?: number, metadata?: Metadata);
    getChild(name: string): Vector | null;
    getChildAt(index: number): Vector | null;
    get(index: number): R | null;
    select<const Names extends readonly string[]>(names: Names): RecordBatch<ProjectedRow<R, Names>>;
    slice(start?: number, end?: number): RecordBatch<R>;
    [Symbol.iterator](): IterableIterator<R>;
    toArray(): R[];
}
export declare function recordBatchFromArrays<S extends Schema>(input: Columns, expected: S): RecordBatch<RowOf<S>>;
export declare function recordBatchFromArrays<C extends Columns>(input: C, expected?: undefined): RecordBatch<ArrayRow<C>>;
export declare function recordBatchFromArrays(input: Columns, expected?: Schema): RecordBatch;
export declare class Table<R extends Row = Row> implements Iterable<R> {
    readonly numRows: number;
    readonly numCols: number;
    private readonly ends;
    private readonly columnViews;
    readonly schema: Schema;
    readonly batches: readonly RecordBatch<R>[];
    readonly fileMetadata: Metadata;
    constructor(schema: Schema, batches: readonly RecordBatch<R>[], fileMetadata?: Metadata);
    get(index: number): R | null;
    getChild(name: string): Vector | null;
    getChildAt(i: number): Vector | null;
    select<const Names extends readonly string[]>(names: Names): Table<ProjectedRow<R, Names>>;
    slice(start?: number, end?: number): Table<R>;
    concat(...others: Table[]): Table<R>;
    [Symbol.iterator](): IterableIterator<R>;
    toArray(): R[];
}
export declare function tableFromArrays<S extends Schema>(input: Columns, expected: S): Table<RowOf<S>>;
export declare function tableFromArrays<C extends Columns>(input: C, expected?: undefined): Table<ArrayRow<C>>;
export declare function tableFromArrays(input: Columns, expected?: Schema): Table;
export declare function tableFromRows<S extends Schema>(rows: readonly Row[], expected: S): Table<RowOf<S>>;
export declare function tableFromRows<const Rows extends readonly Row[]>(rows: Rows, expected?: undefined): Table<RowsValue<Rows>>;
export declare function tableFromRows(rows: readonly Row[], expected?: Schema): Table;
export {};
