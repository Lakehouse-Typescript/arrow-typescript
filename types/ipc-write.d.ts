import type { IPCWriteOptions } from './ipc-options.js';
import { type Schema } from './schema.js';
import { RecordBatch, Table } from './table.js';
export declare const magic: Uint8Array<ArrayBuffer>;
export declare function tableToIPC(table: Table | RecordBatch, format?: 'stream' | 'file', { compression, dictionaryColumns }?: IPCWriteOptions): Uint8Array;
export declare function writeIPCStream(schema: Schema, batches: Iterable<RecordBatch> | AsyncIterable<RecordBatch>, { compression, dictionaryColumns }?: IPCWriteOptions): AsyncGenerator<Uint8Array>;
