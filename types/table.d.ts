import { type Metadata, type Schema } from './schema.js';
import { Vector, type Values } from './vector.js';
export type Row = Record<string, unknown>;
export type Columns = Readonly<Record<string, Values | Vector>>;
export declare class RecordBatch implements Iterable<Row> {
    readonly numCols: number;
    readonly schema: Schema;
    readonly columns: readonly Vector[];
    readonly numRows: number;
    readonly metadata: Metadata;
    constructor(schema: Schema, columns: readonly Vector[], numRows?: number, metadata?: Metadata);
    getChild(name: string): Vector | null;
    getChildAt(index: number): Vector | null;
    get(index: number): Row | null;
    select(names: readonly string[]): RecordBatch;
    slice(start?: number, end?: number): RecordBatch;
    [Symbol.iterator](): IterableIterator<Row>;
    toArray(): Row[];
}
export declare function recordBatchFromArrays(input: Columns, expected?: Schema): RecordBatch;
export declare class Table implements Iterable<Row> {
    readonly numRows: number;
    readonly numCols: number;
    private readonly ends;
    private readonly columnViews;
    readonly schema: Schema;
    readonly batches: readonly RecordBatch[];
    readonly fileMetadata: Metadata;
    constructor(schema: Schema, batches: readonly RecordBatch[], fileMetadata?: Metadata);
    get(index: number): Row | null;
    getChild(name: string): Vector | null;
    getChildAt(i: number): Vector | null;
    select(names: readonly string[]): Table;
    slice(start?: number, end?: number): Table;
    concat(...others: Table[]): Table;
    [Symbol.iterator](): IterableIterator<Row>;
    toArray(): Row[];
}
export declare function tableFromArrays(input: Columns, expected?: Schema): Table;
export declare function tableFromRows(rows: readonly Row[], expected?: Schema): Table;
