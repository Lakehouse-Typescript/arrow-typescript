import { type IPCReadLimits, type IPCReadOptions } from './ipc-options.js';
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
/** Consume the separate header and body supplied by message-based transports. */
export declare function createIPCMessageReader(options?: IPCReadOptions): {
    readonly schema: Schema | undefined;
    read(header: Uint8Array, body: Uint8Array): RecordBatch | undefined;
};
export interface IPCBatchLayout {
    readonly body: Uint8Array;
    readonly length: number;
    readonly nodes: readonly {
        length: number;
        nullCount: number;
    }[];
    readonly buffers: readonly {
        offset: number;
        length: number;
    }[];
    readonly compression?: 'lz4' | 'zstd';
}
/** Inspect dictionary-free IPC for consumers with their own asynchronous buffer codecs. */
export declare function inspectIPCBatches(bytes: Uint8Array, options?: IPCReadLimits): {
    schema: Schema;
    batches: Iterable<IPCBatchLayout>;
};
