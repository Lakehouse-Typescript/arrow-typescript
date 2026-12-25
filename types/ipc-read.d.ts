import { type IPCReadOptions } from './ipc-options.js';
import { RecordBatch, Table } from './table.js';
export declare function tableFromIPC(input: Uint8Array | ArrayBuffer, options?: IPCReadOptions): Table;
export declare function readIPCStream(source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, options?: IPCReadOptions): AsyncGenerator<RecordBatch>;
