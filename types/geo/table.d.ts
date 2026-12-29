import { RecordBatch, Table, type Field, type Row } from '../index.js';
import { type Geometry } from './model.js';
import { type GeometryInfo, type GeometryOptions } from './extension.js';
export interface TableOptions extends GeometryOptions {
    readonly column?: string;
    /** All attribute fields in output order, with explicit types for empty batches. */
    readonly fields?: readonly Field[];
}
export declare function encodeGeometry(value: Geometry | null, info: GeometryInfo): unknown;
export declare function decodeGeometry(value: unknown, info: GeometryInfo): Geometry | null;
export declare function geometryTable(rows: readonly Readonly<Row>[], options?: TableOptions): Table;
export declare function geometryInfo(table: Table | RecordBatch, column?: string): GeometryInfo;
export declare function iterGeometryRows(table: Table | RecordBatch, column?: string): IterableIterator<Row>;
export declare function geometryRows(table: Table | RecordBatch, column?: string): Row[];
/** Reencode the selected column in each batch and reuse all attribute vectors. */
export declare function transcode(table: Table, options: Omit<TableOptions, 'fields' | 'metadata' | 'nullable'>): Table;
