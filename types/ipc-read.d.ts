import { type IPCReadOptions } from './ipc-options.js';
import type { Schema, Metadata } from './schema.js';
import { RecordBatch, Table } from './table.js';
export interface IPCFile {
    readonly schema: Schema;
    readonly fileMetadata: Metadata;
    readonly numRecordBatches: number;
    readBatch(index: number): RecordBatch;
}
/** Read dictionaries once and decode record batches on demand from the footer index. */
export declare function openIPCFile(input: Uint8Array | ArrayBuffer, options?: IPCReadOptions): IPCFile;
export declare function tableFromIPC(input: Uint8Array | ArrayBuffer, options?: IPCReadOptions): Table;
export declare function readIPCStream(source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, options?: IPCReadOptions): AsyncGenerator<RecordBatch>;
