export declare const maxNestingDepth = 64;
export type Compression = 'lz4' | 'zstd';
export interface IPCWriteOptions {
    compression?: Compression;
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
export interface IPCReadOptions extends IPCReadLimits {
    /** Top-level names in output order. An empty list retains just the row counts. */
    columns?: readonly string[];
}
export declare function readLimits(options: IPCReadOptions): Required<IPCReadLimits> & {
    columns: readonly string[] | undefined;
};
