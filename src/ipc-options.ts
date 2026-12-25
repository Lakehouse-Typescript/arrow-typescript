export type Compression = 'lz4' | 'zstd';
export interface IPCWriteOptions {
  compression?: Compression;
  /** Top-level UTF-8 fields to encode. Use [] for plain output. */
  dictionaryColumns?: readonly string[];
}
export interface IPCReadOptions {
  /** Limit for one message header or file footer. */
  maxMetadataBytes?: number;
  /** Limit for the encoded body of one record or dictionary batch. */
  maxBodyBytes?: number;
  /** Limit for the sum of decoded buffer lengths in one batch. */
  maxDecodedBytes?: number;
}

export function readLimits(options: IPCReadOptions): Required<IPCReadOptions> {
  function limit(n: number | undefined, fallback: number) {
    if (n === undefined) return fallback;
    if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('Invalid IPC read limit');
    return n;
  }
  return {
    maxMetadataBytes: limit(options.maxMetadataBytes, 64 * 1024 ** 2),
    maxBodyBytes: limit(options.maxBodyBytes, 2 ** 31),
    maxDecodedBytes: limit(options.maxDecodedBytes, 2 ** 31),
  };
}
