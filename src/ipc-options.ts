// Count the root field and every child down to the leaf, as in Arrow C++.
export const maxNestingDepth = 64;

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

export interface IPCReadOptions extends IPCReadLimits {
  /** Use this decoder for Zstandard buffers in this reader. */
  zstd?: Pick<ZstdCodec, 'decompress'>;
  /** Top-level names in output order. An empty list retains just the row counts. */
  columns?: readonly string[];
}

export function readLimits(options: IPCReadOptions): Required<IPCReadLimits> & {
  columns: readonly string[] | undefined;
  zstd: IPCReadOptions['zstd'];
} {
  if (options.columns !== undefined && !Array.isArray(options.columns)) {
    throw new TypeError('Expected an array of column names');
  }
  const columns = options.columns && Array.from(options.columns);
  if (columns?.some(name => typeof name !== 'string')) throw new TypeError('Expected string column names');
  function limit(n: number | undefined, fallback: number) {
    if (n === undefined) return fallback;
    if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('Invalid IPC read limit');
    return n;
  }
  return {
    columns,
    zstd: options.zstd,
    maxMetadataBytes: limit(options.maxMetadataBytes, 64 * 1024 ** 2),
    maxBodyBytes: limit(options.maxBodyBytes, 2 ** 31),
    maxDecodedBytes: limit(options.maxDecodedBytes, 2 ** 31),
  };
}
