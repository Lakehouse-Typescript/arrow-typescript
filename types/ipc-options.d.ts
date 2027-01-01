export declare const maxNestingDepth = 64;
export type Compression = 'lz4' | 'zstd';
/** Synchronous operations on individual Zstandard frames. */
export interface ZstdCodec {
    compress(data: Uint8Array): Uint8Array;
    /** Limit output to the declared size and return exactly that many bytes. */
    decompress(data: Uint8Array, decodedLength: number): Uint8Array;
}
export interface IPCWriteOptions {
    compression?: Compression;
    /** Use this encoder for Zstandard buffers in this writer. */
    zstd?: Pick<ZstdCodec, 'compress'>;
    /** Top-level UTF-8 fields to encode. Use [] for plain output. */
    dictionaryColumns?: readonly string[];
}
export interface IPCReadLimits {
    /** Limit for one message header or file footer. */
    maxMetadataBytes?: number;
    /** Limit for the encoded body of one record or dictionary batch. */
    maxBodyBytes?: number;
    /** Limit for the sum of decoded buffer lengths in one batch. */
    maxDecodedBytes?: number;
}
/** Byte budgets for each IPC header, encoded batch and decoded batch. */
export declare const defaultIPCReadLimits: Readonly<Required<IPCReadLimits>>;
export type IPCReadLimit = keyof IPCReadLimits | 'maxProjectedBytes';
/** The first byte count known to exceed the configured budget. */
export declare class IPCReadLimitError extends RangeError {
    readonly resource: IPCReadLimit;
    readonly limitName: IPCReadLimit;
    readonly actual: number;
    readonly limit: number;
    readonly unit = "bytes";
    constructor(resource: IPCReadLimit, actual: number, limit: number, reason?: string);
}
/** Match a read limit failure, optionally for specific option names. */
export declare function isIPCReadLimitError<K extends IPCReadLimit>(error: unknown, resource: K, ...others: K[]): error is IPCReadLimitError & {
    readonly resource: K;
    readonly limitName: K;
};
export declare function isIPCReadLimitError(error: unknown, ...resources: IPCReadLimit[]): error is IPCReadLimitError;
export declare function checkReadLimit(resource: IPCReadLimit, actual: number, limit: number, reason?: string): void;
export interface IPCReadOptions extends IPCReadLimits {
    /** Use this decoder for Zstandard buffers in this reader. */
    zstd?: Pick<ZstdCodec, 'decompress'>;
    /** Top-level names in output order. An empty list retains just the row counts. */
    columns?: readonly string[];
}
export declare function readLimits(options: IPCReadOptions): Required<IPCReadLimits> & {
    columns: readonly string[] | undefined;
    zstd: IPCReadOptions['zstd'];
};
