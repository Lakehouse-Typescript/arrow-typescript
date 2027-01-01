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

/** Byte budgets for each IPC header, encoded batch and decoded batch. */
export const defaultIPCReadLimits: Readonly<Required<IPCReadLimits>> = Object.freeze({
  maxMetadataBytes: 64 * 1024 ** 2,
  maxBodyBytes: 2 ** 31,
  maxDecodedBytes: 2 ** 31,
});

export type IPCReadLimit = keyof IPCReadLimits | 'maxProjectedBytes';

const descriptions: Record<IPCReadLimit, string> = {
  maxMetadataBytes: 'metadata limit',
  maxBodyBytes: 'body limit',
  maxDecodedBytes: 'decoded buffer limit',
  maxProjectedBytes: 'projected buffer limit',
};

/** The first byte count known to exceed the configured budget. */
export class IPCReadLimitError extends RangeError {
  readonly resource: IPCReadLimit;
  readonly limitName: IPCReadLimit;
  readonly actual: number;
  readonly limit: number;
  readonly unit = 'bytes';

  constructor(resource: IPCReadLimit, actual: number, limit: number, reason = descriptions[resource]) {
    super(`Invalid Arrow IPC: ${reason} (${actual} bytes, limit ${limit} bytes)`);
    this.name = 'IPCReadLimitError';
    this.resource = resource;
    this.limitName = resource;
    this.actual = actual;
    this.limit = limit;
  }
}

/** Match a read limit failure, optionally for specific option names. */
export function isIPCReadLimitError<K extends IPCReadLimit>(
  error: unknown, resource: K, ...others: K[]
): error is IPCReadLimitError & { readonly resource: K; readonly limitName: K };
export function isIPCReadLimitError(error: unknown, ...resources: IPCReadLimit[]): error is IPCReadLimitError;
export function isIPCReadLimitError(error: unknown, ...resources: IPCReadLimit[]): error is IPCReadLimitError {
  return error instanceof IPCReadLimitError &&
    (resources.length === 0 || resources.includes(error.resource));
}

export function checkReadLimit(resource: IPCReadLimit, actual: number, limit: number, reason?: string) {
  if (actual > limit) {
    throw new IPCReadLimitError(resource, actual, limit, reason);
  }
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
  if (columns?.some(name => typeof name !== 'string')) {
    throw new TypeError('Expected string column names');
  }
  function limit(name: keyof IPCReadLimits) {
    const n = options[name];
    if (n === undefined) {
      return defaultIPCReadLimits[name];
    }
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new RangeError(`Invalid IPC read limit: ${name} must be a nonnegative safe integer`);
    }
    return n;
  }
  return {
    columns,
    zstd: options.zstd,
    maxMetadataBytes: limit('maxMetadataBytes'),
    maxBodyBytes: limit('maxBodyBytes'),
    maxDecodedBytes: limit('maxDecodedBytes'),
  };
}
