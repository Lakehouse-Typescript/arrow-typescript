import { type IPCWriteOptions } from './ipc-options.js';
import { type Schema } from './schema.js';
import { RecordBatch, Table } from './table.js';
export declare const magic: Uint8Array<ArrayBuffer>;
export declare function tableToIPC(table: Table | RecordBatch, format?: 'stream' | 'file', { compression, dictionaryColumns, zstd }?: IPCWriteOptions): Uint8Array<ArrayBuffer>;
export declare function writeIPCStream(schema: Schema, batches: Iterable<RecordBatch> | AsyncIterable<RecordBatch>, { compression, dictionaryColumns, zstd }?: IPCWriteOptions): AsyncGenerator<Uint8Array>;
/** A transport message. The header excludes the stream length prefix. */
export interface IPCMessage {
    readonly header: Uint8Array;
    readonly body: Uint8Array;
}
/** One encoder per stream, retaining dictionary state between record batches. */
export declare function createIPCMessageWriter(schema: Schema, { compression, dictionaryColumns, zstd }?: IPCWriteOptions): {
    schema: IPCMessage;
    write(batch: RecordBatch): Generator<IPCMessage, void, unknown>;
};
