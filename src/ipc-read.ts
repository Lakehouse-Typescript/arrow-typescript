import { readLimits, type IPCReadOptions } from './ipc-options.js';
import { BatchReader } from './ipc-batch.js';
import { check, decodeMessage, decodeSchema, Meta, size, view } from './ipc-metadata.js';
import { magic } from './ipc-write.js';
import type { Schema, Metadata } from './schema.js';
import { RecordBatch, Table } from './table.js';

function hasMagic(bytes: Uint8Array, offset: number) {
  return magic.every((value, i) => bytes[offset + i] === value);
}

export interface IPCFile {
  readonly schema: Schema;
  readonly fileMetadata: Metadata;
  readonly numRecordBatches: number;
  readBatch(index: number): RecordBatch;
}

/** Read dictionaries once and decode record batches on demand from the footer index. */
export function openIPCFile(input: Uint8Array | ArrayBuffer, options: IPCReadOptions = {}): IPCFile {
  const bytes = input instanceof Uint8Array
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
  check(hasMagic(bytes, 0), 'missing file magic');
  return readFile(bytes, readLimits(options));
}

function readFile(bytes: Uint8Array, limits: Required<IPCReadOptions>): IPCFile {
  const end = bytes.length - 10;
  check(end >= 8 && hasMagic(bytes, end + 4), 'missing file trailer');
  const footerSize = view(bytes).getInt32(end, true);
  const start = end - footerSize;
  check(footerSize <= limits.maxMetadataBytes, 'footer metadata limit');
  check(footerSize > 0 && start >= 8, 'footer length');
  const footer = new Meta(view(bytes.subarray(start, end)));
  check([3, 4].includes(footer.short(0)), 'unsupported file version');
  const reader = new BatchReader(decodeSchema(footer.table(1)), limits.maxDecodedBytes);
  const data = view(bytes);
  const dictionaries = footer.vector(2, 24);
  const records = footer.vector(3, 24);
  function block(kind: 2 | 3, p: number) {
    const offset = size(footer.data.getBigInt64(p, true));
    const metadataLength = footer.data.getInt32(p + 8, true);
    const bodyLength = size(footer.data.getBigInt64(p + 16, true));
    const bodyStart = offset + metadataLength;
    check(offset >= 8 && metadataLength > 4 && bodyStart + bodyLength <= start, 'file block bounds');
    const first = data.getInt32(offset, true);
    const prefix = first === -1 ? 8 : 4;
    const length = first === -1 ? data.getInt32(offset + 4, true) : first;
    check(length > 0 && length + prefix === metadataLength, 'file block metadata length');
    check(length <= limits.maxMetadataBytes, 'metadata limit');
    check(bodyLength <= limits.maxBodyBytes, 'body limit');
    const message = decodeMessage(bytes.subarray(offset + prefix, bodyStart));
    check(message.kind === kind && message.length === bodyLength, 'file block header mismatch');
    const body = bytes.subarray(bodyStart, bodyStart + bodyLength);
    return { message, body };
  }
  for (let i = 0; i < dictionaries.length; ++i) {
    const { message, body } = block(2, dictionaries.start + i * 24);
    reader.dictionary(message.header, body);
  }
  return {
    schema: reader.schema,
    fileMetadata: footer.metadata(4),
    numRecordBatches: records.length,
    readBatch(index: number) {
      if (!Number.isInteger(index) || index < 0 || index >= records.length) throw new RangeError('Batch index out of range');
      const { message, body } = block(3, records.start + index * 24);
      return reader.batch(message.header, body, message.metadata);
    },
  };
}

class StreamReader {
  reader?: BatchReader;
  private readonly limits: Required<IPCReadOptions>;
  constructor(limits: Required<IPCReadOptions>) {
    this.limits = limits;
  }
  accept(message: ReturnType<typeof decodeMessage>, body: Uint8Array) {
    if (message.kind === 1) {
      check(!this.reader && !body.length, 'unexpected schema');
      this.reader = new BatchReader(decodeSchema(message.header), this.limits.maxDecodedBytes);
    } else {
      check(this.reader, 'expected schema before data');
      if (message.kind === 2) this.reader.dictionary(message.header, body);
      else return this.reader.batch(message.header, body, message.metadata);
    }
  }
}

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
    check(length <= limits.maxMetadataBytes, 'metadata limit');
    const message = decodeMessage(take(length));
    check(message.length <= limits.maxBodyBytes, 'body limit');
    const batch = stream.accept(message, take(message.length));
    if (batch) batches.push(batch);
  }
  check(stream.reader, 'missing schema');
  return new Table(stream.reader.schema, batches);
}

// Retain at most one unread input chunk. A contiguous frame remains a view of its source.
async function* chunks(source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>) {
  for await (const bytes of source) {
    if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected Uint8Array stream chunks');
    if (bytes.length) yield new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
}

export async function* readIPCStream(
  source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, options: IPCReadOptions = {},
): AsyncGenerator<RecordBatch> {
  const limits = readLimits(options);
  const input = chunks(source);
  const stream = new StreamReader(limits);
  let pending: Uint8Array = new Uint8Array();
  async function take(n: number, allowEOF = false): Promise<Uint8Array> {
    check(n >= 0, 'negative frame size');
    if (!n) return new Uint8Array();
    let bytes: Uint8Array = new Uint8Array();
    let length = 0;
    while (length < n) {
      if (!pending.length) {
        const next = await input.next();
        if (next.done && allowEOF && !length) return new Uint8Array();
        check(!next.done, 'truncated stream');
        pending = next.value;
      }
      const count = Math.min(n - length, pending.length);
      const part = pending.subarray(0, count);
      pending = pending.subarray(count);
      if (count === n) return part;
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
  try {
    while (true) {
      const prefix = await take(4, true);
      if (!prefix.length) break;
      let length = view(prefix).getInt32(0, true);
      if (length === -1) length = view(await take(4)).getInt32(0, true);
      if (!length) break;
      check(length <= limits.maxMetadataBytes, 'metadata limit');
      const message = decodeMessage(await take(length));
      check(message.length <= limits.maxBodyBytes, 'body limit');
      const batch = stream.accept(message, await take(message.length));
      if (batch) yield batch;
    }
    check(stream.reader, 'missing schema');
  } finally {
    await input.return(undefined);
  }
}
