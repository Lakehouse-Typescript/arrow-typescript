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
/** A stable, random-access byte source. Offsets are absolute and lengths are in bytes. */
export interface IPCRangeSource {
    readonly size: number;
    /** Return exactly length bytes. The reader can retain views of the returned data. */
    readAt(offset: number, length: number, signal?: AbortSignal): Uint8Array | Promise<Uint8Array>;
}
export interface IPCReadRangeSource {
    readonly size: number;
    /** Return exactly length bytes starting at offset. */
    readRange(offset: number, length: number, signal?: AbortSignal): Uint8Array | Promise<Uint8Array>;
}
export type RangeSource = IPCReadRangeSource;
export type IPCFileInput = Uint8Array | ArrayBuffer | IPCRangeSource | IPCReadRangeSource;
export interface IPCFileReadOptions extends IPCReadOptions {
    /** Cancels opening and subsequent reads from this source. */
    signal?: AbortSignal;
    /** Maximum simultaneous range requests across this source, including concurrent batches. Defaults to 4. */
    maxConcurrentReads?: number;
    /** Limit on encoded bytes fetched per record or dictionary batch, including coalesced padding. Defaults to maxBodyBytes. */
    maxProjectedBytes?: number;
}
export interface AsyncIPCFile extends Omit<IPCFile, 'readBatch'> {
    readBatch(index: number): Promise<RecordBatch>;
}
/** Open an IPC file by range, fetching only selected column buffers when projected. */
export declare function openIPCFileAsync(input: IPCFileInput, options?: IPCFileReadOptions): Promise<AsyncIPCFile>;
export declare function tableFromIPC(input: Uint8Array | ArrayBuffer, options?: IPCReadOptions): Table;
export interface IPCStreamReadOptions extends IPCReadOptions {
    /** Cancels opening and subsequent reads, including a pending transport read. */
    signal?: AbortSignal;
    /** Require an explicit end marker in addition to transport EOF. */
    requireEndMarker?: boolean;
}
export interface AsyncIPCStream {
    readonly schema: Schema;
    readonly batches: AsyncGenerator<RecordBatch>;
    /** Release the input early, for example after inspecting the schema. */
    close(): Promise<void>;
}
export type IPCRangeStreamReadOptions = IPCStreamReadOptions & IPCFileReadOptions;
export interface AsyncIPCRangeStream extends AsyncIPCStream {
    /** All source fields, even for a count-only projection. */
    readonly sourceSchema: Schema;
}
/** Read a finite IPC stream from storage by range, skipping unselected buffers. */
export declare function openIPCRangeStream(input: IPCFileInput, options?: IPCRangeStreamReadOptions): Promise<AsyncIPCRangeStream>;
type StreamInput = AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
/** Open one finite stream. Exhaust batches to verify the end of the transport. */
export declare function openIPCStream(source: StreamInput, options?: IPCStreamReadOptions): Promise<AsyncIPCStream>;
export declare function readIPCStream(source: StreamInput, options?: IPCReadOptions): AsyncGenerator<RecordBatch>;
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
    /** Number of payload buffers per binaryView or utf8View field in schema traversal order. */
    readonly variadicBufferCounts?: readonly number[];
    readonly compression?: 'lz4' | 'zstd';
}
/** Inspect dictionary-free IPC for consumers with their own asynchronous buffer codecs. */
export declare function inspectIPCBatches(bytes: Uint8Array, options?: IPCReadLimits): {
    schema: Schema;
    batches: Iterable<IPCBatchLayout>;
};
export {};
