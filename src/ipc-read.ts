/// <reference lib="esnext.disposable" preserve="true" />
import { checkReadLimit, readLimits, type IPCReadLimits, type IPCReadOptions } from './ipc-options.js';
import { BatchReader, type BatchBody } from './ipc-batch.js';
import { check, decodeMessage, decodeSchema, Meta, size, view } from './ipc-metadata.js';
import { fileBlocks, hasMagic, rangeFileBlocks } from './ipc-file.js';
import { readBuffers } from './ipc-ranges.js';
import { readRangeStream } from './ipc-stream-range.js';
import type { Schema, Metadata } from './schema.js';
import { RecordBatch, Table, type ProjectedRow, type Row } from './table.js';

type ReadSettings = ReturnType<typeof readLimits>;

type IPCRow<C extends readonly string[]> = ProjectedRow<Row, C>;
// Infer a tuple from the caller alone, including fixed names after a spread.
type ProjectedOptions<Options, C extends readonly string[]> = Omit<Options, 'columns'> & { columns: C };

export interface IPCFile<R extends Row = Row> {
  readonly schema: Schema;
  readonly fileMetadata: Metadata;
  readonly numRecordBatches: number;
  readBatch(index: number): RecordBatch<R>;
}

/** Read dictionaries once and decode record batches on demand from the footer index. */
export function openIPCFile<const C extends readonly string[]>(
  input: Uint8Array | ArrayBuffer, options: ProjectedOptions<IPCReadOptions, C>,
): IPCFile<IPCRow<C>>;
export function openIPCFile(input: Uint8Array | ArrayBuffer, options?: IPCReadOptions): IPCFile;
export function openIPCFile(input: Uint8Array | ArrayBuffer, options: IPCReadOptions = {}): IPCFile {
  const limits = readLimits(options);
  const bytes = input instanceof Uint8Array
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
  check(hasMagic(bytes, 0), 'missing file magic');
  return readFile(bytes, limits);
}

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

export interface AsyncIPCFile<R extends Row = Row> extends Omit<IPCFile<R>, 'readBatch'> {
  readBatch(index: number): Promise<RecordBatch<R>>;
}

/** Open an IPC file by range, fetching only selected column buffers when projected. */
export function openIPCFileAsync<const C extends readonly string[]>(
  input: IPCFileInput, options: ProjectedOptions<IPCFileReadOptions, C>,
): Promise<AsyncIPCFile<IPCRow<C>>>;
export function openIPCFileAsync(input: IPCFileInput, options?: IPCFileReadOptions): Promise<AsyncIPCFile>;
export async function openIPCFileAsync(input: IPCFileInput, options: IPCFileReadOptions = {}): Promise<AsyncIPCFile> {
  const { signal } = options;
  signal?.throwIfAborted();
  const limits = readLimits(options);
  const { info, dictionaries, records, block, footer } =
    await rangeFileBlocks(input, limits, options);
  const reader = new BatchReader(info, limits);
  for (let i = 0; i < dictionaries.length; ++i) {
    const { message, body } = await block(2, i, reader);
    reader.dictionary(message, body, 'file');
  }
  return {
    schema: reader.schema,
    fileMetadata: footer.metadata(4),
    numRecordBatches: records.length,
    async readBatch(index: number) {
      signal?.throwIfAborted();
      const { message, body } = await block(3, index, reader);
      return reader.batch(message, body);
    },
  };
}

function readFile(bytes: Uint8Array, limits: ReadSettings): IPCFile {
  const { info, dictionaries, records, block, footer } = fileBlocks(bytes, limits);
  const reader = new BatchReader(info, limits);
  for (let i = 0; i < dictionaries.length; ++i) {
    const { message, body } = block(2, i);
    reader.dictionary(message, body, 'file');
  }
  return {
    schema: reader.schema,
    fileMetadata: footer.metadata(4),
    numRecordBatches: records.length,
    readBatch(index: number) {
      const { message, body } = block(3, index);
      return reader.batch(message, body);
    },
  };
}

class StreamReader {
  reader?: BatchReader;
  private readonly limits: ReadSettings;
  constructor(limits: ReadSettings) {
    this.limits = limits;
  }
  accept(message: ReturnType<typeof decodeMessage>, body: BatchBody) {
    if (message.kind === 1) {
      check(!this.reader && !body.length, 'unexpected schema');
      this.reader = new BatchReader(decodeSchema(message.header), this.limits);
    } else {
      check(this.reader, 'expected schema before data');
      if (message.kind === 2) this.reader.dictionary(message, body, 'stream');
      else return this.reader.batch(message, body);
    }
  }
}

export function tableFromIPC<const C extends readonly string[]>(
  input: Uint8Array | ArrayBuffer, options: ProjectedOptions<IPCReadOptions, C>,
): Table<IPCRow<C>>;
export function tableFromIPC(input: Uint8Array | ArrayBuffer, options?: IPCReadOptions): Table;
export function tableFromIPC(input: Uint8Array | ArrayBuffer, options: IPCReadOptions = {}): Table {
  const limits = readLimits(options);
  const bytes = input instanceof Uint8Array
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
  if (hasMagic(bytes, 0)) {
    const file = readFile(bytes, limits);
    const batches = Array.from({ length: file.numRecordBatches }, (_, i) => file.readBatch(i));
    return new Table(file.schema, batches, file.fileMetadata);
  }
  const batches: RecordBatch[] = [];
  const stream = new StreamReader(limits);
  for (const { message, body } of streamFrames(bytes, limits)) {
    const batch = stream.accept(message, body);
    if (batch) batches.push(batch);
  }
  check(stream.reader, 'missing schema');
  return new Table(stream.reader.schema, batches);
}

export interface IPCStreamReadOptions extends IPCReadOptions {
  /** Cancels opening and subsequent reads, including a pending transport read. */
  signal?: AbortSignal;
  /** Require an explicit end marker in addition to transport EOF. */
  requireEndMarker?: boolean;
}

export interface AsyncIPCStream<R extends Row = Row> extends AsyncDisposable {
  readonly schema: Schema;
  readonly batches: AsyncGenerator<RecordBatch<R>>;
  /** Release the input early, for example after inspecting the schema. */
  close(): Promise<void>;
}

export type IPCRangeStreamReadOptions = IPCStreamReadOptions & IPCFileReadOptions;

export interface AsyncIPCRangeStream<R extends Row = Row> extends AsyncIPCStream<R> {
  /** All source fields, even for a count-only projection. */
  readonly sourceSchema: Schema;
}

/** Read a finite IPC stream from storage by range, skipping unselected buffers. */
export function openIPCRangeStream<const C extends readonly string[]>(
  input: IPCFileInput, options: ProjectedOptions<IPCRangeStreamReadOptions, C>,
): Promise<AsyncIPCRangeStream<IPCRow<C>>>;
export function openIPCRangeStream(input: IPCFileInput, options?: IPCRangeStreamReadOptions): Promise<AsyncIPCRangeStream>;
export function openIPCRangeStream(
  input: IPCFileInput, options: IPCRangeStreamReadOptions = {},
): Promise<AsyncIPCRangeStream> {
  return readRangeStream(input, options);
}

export type IPCStreamInput = AsyncIterable<Uint8Array> | Iterable<Uint8Array>;

/** Open one finite stream. Exhaust batches to verify the end of the transport. */
export function openIPCStream<const C extends readonly string[]>(
  source: IPCStreamInput, options: ProjectedOptions<IPCStreamReadOptions, C>,
): Promise<AsyncIPCStream<IPCRow<C>>>;
export function openIPCStream(source: IPCStreamInput, options?: IPCStreamReadOptions): Promise<AsyncIPCStream>;
export async function openIPCStream(source: IPCStreamInput, options: IPCStreamReadOptions = {}): Promise<AsyncIPCStream> {
  const { signal } = options;
  const stop = new AbortController();
  const frames = decodeStream(source, options, signal ? AbortSignal.any([signal, stop.signal]) : stop.signal);
  const first = await frames.next();
  check(!first.done && !(first.value instanceof RecordBatch), 'missing schema');
  async function close() {
    const done = frames.return(undefined);
    stop.abort();
    await done;
  }
  return {
    schema: first.value,
    // The only schema was consumed above. Returning the paused iterator directly
    // lets callers release it even before asking for the first record batch.
    batches: frames as AsyncGenerator<RecordBatch>,
    close,
    [Symbol.asyncDispose]: close,
  };
}

/** Read live batches through the first end marker, releasing the transport on cancellation. */
export function readIPCStream<const C extends readonly string[]>(
  source: IPCStreamInput, options: ProjectedOptions<IPCStreamReadOptions, C>,
): AsyncGenerator<RecordBatch<IPCRow<C>>>;
export function readIPCStream(source: IPCStreamInput, options?: IPCStreamReadOptions): AsyncGenerator<RecordBatch>;
export async function* readIPCStream(
  source: IPCStreamInput, options: IPCStreamReadOptions = {},
): AsyncGenerator<RecordBatch> {
  // Live transports can continue after a marker. Only openIPCStream reads to EOF.
  for await (const frame of decodeStream(source, options)) {
    if (frame instanceof RecordBatch) yield frame;
  }
}

async function* decodeStream(
  source: IPCStreamInput, options: IPCStreamReadOptions, finiteSignal?: AbortSignal,
): AsyncGenerator<Schema | RecordBatch> {
  const finite = finiteSignal !== undefined;
  const signal = finiteSignal ?? options.signal;
  signal?.throwIfAborted();
  const { requireEndMarker = false } = options;
  if (typeof requireEndMarker !== 'boolean') {
    throw new TypeError('Expected a boolean requireEndMarker');
  }
  const limits = readLimits(options);
  // Ordinary chunk arrays provide stable storage. Iterators may refill one
  // buffer on the next pull, while a header, projected range or dictionary is still in use.
  const borrow = !finite && Array.isArray(source) && !(Symbol.asyncIterator in source)
    && source[Symbol.iterator] === Array.prototype[Symbol.iterator];
  const input = Symbol.asyncIterator in source ? source[Symbol.asyncIterator]() : source[Symbol.iterator]();
  const stream = new StreamReader(limits);
  let ended = false;
  let interrupted = false;
  let failed = false;
  let interrupt: ((reason: unknown) => void) | undefined;
  let closing: Promise<unknown> | undefined;
  function release() {
    if (!ended) closing ??= Promise.resolve().then(() => input.return?.());
    return closing;
  }
  function abort() {
    if (interrupt) {
      interrupted = true;
      interrupt(signal!.reason);
    }
    // Release a paused input even if the consumer never asks for another batch.
    void release()?.catch(() => {});
  }
  signal?.addEventListener('abort', abort, { once: true });

  async function nextChunk(): Promise<Uint8Array> {
    while (true) {
      signal?.throwIfAborted();
      const result = input.next();
      let next;
      if (!signal || !('then' in result)) next = await result;
      else {
        try {
          next = await new Promise<IteratorResult<Uint8Array>>((resolve, reject) => {
            interrupt = reject;
            result.then(resolve, reject);
            if (signal.aborted) abort();
          });
        } finally {
          interrupt = undefined;
        }
      }
      signal?.throwIfAborted();
      if (next.done) {
        ended = true;
        return new Uint8Array();
      }
      const bytes = next.value instanceof Uint8Array ? next.value : await next.value;
      if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected Uint8Array stream chunks');
      if (bytes.length) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
  }
  let pending: Uint8Array = new Uint8Array();
  async function take(n: number, mode?: 'allowEOF' | 'skip'): Promise<Uint8Array> {
    check(n >= 0, 'negative frame size');
    if (!n) return new Uint8Array();
    let bytes: Uint8Array = new Uint8Array();
    let length = 0;
    while (length < n) {
      if (!pending.length) {
        pending = await nextChunk();
        if (!pending.length && mode === 'allowEOF' && !length) return pending;
        check(pending.length, 'truncated stream');
      }
      const count = Math.min(n - length, pending.length);
      if (mode === 'skip') {
        pending = pending.subarray(count);
        length += count;
        continue;
      }
      const part = pending.subarray(0, count);
      pending = pending.subarray(count);
      if (count === n) return borrow ? part : part.slice();
      // Grow with actual input. A fragmented frame needs one buffer even for
      // one-byte chunks, and a truncated header cannot force a full allocation.
      if (length + count > bytes.length) {
        const capacity = Math.min(n, Math.max(4096, length + count, bytes.length * 2));
        const next = new Uint8Array(capacity);
        next.set(bytes);
        bytes = next;
      }
      bytes.set(part, length);
      length += count;
    }
    return bytes;
  }
  function takeBody(message: ReturnType<typeof decodeMessage>) {
    const length = message.length;
    if (!limits.columns || !stream.reader || message.kind === 1 || (borrow && length <= pending.length)) return take(length);
    // The file reader's plan groups selected buffers in byte order. Drain
    // skipped columns and padding so the next frame starts at the right byte.
    return readBuffers(async groups => {
      const parts: Uint8Array[] = [];
      let position = 0;
      for (const group of groups) {
        if (group.offset > position) await take(group.offset - position, 'skip');
        parts.push(await take(group.length));
        position = group.offset + group.length;
      }
      if (position < length) await take(length - position, 'skip');
      return parts;
    }, 0, length, stream.reader.ranges(message));
  }
  try {
    while (true) {
      signal?.throwIfAborted();
      const prefix = await take(4, 'allowEOF');
      if (!prefix.length) {
        check(!requireEndMarker, 'missing stream end marker');
        break;
      }
      let length = view(prefix).getInt32(0, true);
      if (length === -1) length = view(await take(4)).getInt32(0, true);
      if (!length) {
        if (finite) check(!pending.length && !(await nextChunk()).length, 'trailing bytes after stream');
        break;
      }
      checkReadLimit('maxMetadataBytes', length, limits.maxMetadataBytes);
      const message = decodeMessage(await take(length));
      checkReadLimit('maxBodyBytes', message.length, limits.maxBodyBytes);
      const batch = stream.accept(message, await takeBody(message));
      signal?.throwIfAborted();
      if (batch) yield batch;
      else if (finite && message.kind === 1) yield stream.reader!.schema;
    }
    check(stream.reader, 'missing schema');
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
    // An async generator queues return() behind a stalled next(). Only that
    // case needs detached cleanup. Preserve a read error over a cleanup error.
    if (!interrupted) {
      if (failed) await release()?.catch(() => {});
      else await release();
    }
  }
}

export interface IPCMessageReader<R extends Row = Row> {
  readonly schema: Schema | undefined;
  read(header: Uint8Array, body: Uint8Array): RecordBatch<R> | undefined;
}

/** Consume the separate header and body supplied by message-based transports. */
export function createIPCMessageReader<const C extends readonly string[]>(
  options: ProjectedOptions<IPCReadOptions, C>,
): IPCMessageReader<IPCRow<C>>;
export function createIPCMessageReader(options?: IPCReadOptions): IPCMessageReader;
export function createIPCMessageReader(options: IPCReadOptions = {}) {
  const limits = readLimits(options);
  const stream = new StreamReader(limits);
  return {
    get schema(): Schema | undefined { return stream.reader?.schema; },
    read(header: Uint8Array, body: Uint8Array): RecordBatch | undefined {
      checkReadLimit('maxMetadataBytes', header.length, limits.maxMetadataBytes);
      const message = decodeMessage(header);
      checkReadLimit('maxBodyBytes', message.length, limits.maxBodyBytes);
      check(body.length === message.length, 'message body length mismatch');
      return stream.accept(message, body);
    },
  };
}

function* streamFrames(bytes: Uint8Array, limits: ReadSettings) {
  let pos = 0;
  function take(n: number) {
    check(n >= 0 && pos + n <= bytes.length, 'truncated stream');
    const start = pos;
    pos += n;
    return bytes.subarray(start, pos);
  }
  while (pos < bytes.length) {
    let length = view(take(4)).getInt32(0, true);
    if (length === -1) length = view(take(4)).getInt32(0, true);
    if (length === 0) {
      check(pos === bytes.length, 'trailing bytes after stream');
      break;
    }
    checkReadLimit('maxMetadataBytes', length, limits.maxMetadataBytes);
    const message = decodeMessage(take(length));
    checkReadLimit('maxBodyBytes', message.length, limits.maxBodyBytes);
    yield { message, body: take(message.length) };
  }
}

export interface IPCBatchLayout {
  readonly body: Uint8Array;
  readonly length: number;
  readonly nodes: readonly { length: number; nullCount: number }[];
  readonly buffers: readonly { offset: number; length: number }[];
  /** Number of payload buffers per binaryView or utf8View field in schema traversal order. */
  readonly variadicBufferCounts?: readonly number[];
  readonly compression?: 'lz4' | 'zstd';
}

function layout(header: Meta, body: Uint8Array): IPCBatchLayout {
  const nodes = header.vector(1, 16);
  const buffers = header.vector(2, 16);
  const variadic = header.vector(4, 8);
  const read = (pos: number) => size(header.data.getBigInt64(pos, true));
  const codec = header.slot(3) ? header.table(3) : undefined;
  if (codec) check(codec.byte(0) <= 1 && codec.byte(1) === 0, 'unsupported compression');
  return {
    body, length: size(header.long(0)),
    nodes: Array.from({ length: nodes.length }, (_, i) => ({
      length: read(nodes.start + i * 16), nullCount: read(nodes.start + i * 16 + 8),
    })),
    buffers: Array.from({ length: buffers.length }, (_, i) => {
      const offset = read(buffers.start + i * 16), length = read(buffers.start + i * 16 + 8);
      check(offset + length <= body.length, 'buffer bounds');
      return { offset, length };
    }),
    ...(variadic.length && { variadicBufferCounts: Array.from({ length: variadic.length },
      (_, i) => read(variadic.start + i * 8)) }),
    ...(codec && { compression: codec.byte(0) ? 'zstd' : 'lz4' }),
  };
}

/** Inspect dictionary-free IPC for consumers with their own asynchronous buffer codecs. */
export function inspectIPCBatches(bytes: Uint8Array, options: IPCReadLimits = {}): {
  schema: Schema; batches: Iterable<IPCBatchLayout>;
} {
  const limits = readLimits(options);
  if (limits.columns) throw new TypeError('Raw IPC layouts require all columns');
  if (hasMagic(bytes, 0)) {
    const { info, dictionaries, records, block } = fileBlocks(bytes, limits);
    check(!dictionaries.length && !info.dictionaries.size, 'expected dictionary-free file');
    function* batches() {
      for (let i = 0; i < records.length; ++i) {
        const { message, body } = block(3, i);
        yield layout(message.header, body);
      }
    }
    return { schema: info.schema, batches: batches() };
  }
  const frames = streamFrames(bytes, limits);
  const first = frames.next();
  check(!first.done && first.value.message.kind === 1 && !first.value.body.length, 'expected schema');
  const info = decodeSchema(first.value.message.header);
  check(!info.dictionaries.size, 'expected dictionary-free stream');
  function* batches() {
    for (const { message, body } of frames) {
      check(message.kind === 3, 'expected record batch');
      yield layout(message.header, body);
    }
  }
  return { schema: info.schema, batches: batches() };
}
