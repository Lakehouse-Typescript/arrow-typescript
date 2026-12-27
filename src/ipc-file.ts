import type { BatchBody, BatchReader } from './ipc-batch.js';
import { check, decodeMessage, decodeSchema, Meta, size, view } from './ipc-metadata.js';
import type { readLimits } from './ipc-options.js';
import type { IPCRangeSource, IPCReadRangeSource } from './ipc-read.js';
import { magic } from './ipc-write.js';

type ReadSettings = ReturnType<typeof readLimits>;
type BlockKind = 2 | 3;

export function hasMagic(bytes: Uint8Array, offset: number) {
  return magic.every((value, i) => bytes[offset + i] === value);
}

function footerStart(trailer: Uint8Array, end: number, limits: ReadSettings) {
  check(end >= 8 && hasMagic(trailer, 4), 'missing file trailer');
  const length = view(trailer).getInt32(0, true);
  check(length <= limits.maxMetadataBytes, 'footer metadata limit');
  check(length > 0 && end - length >= 8, 'footer length');
  return end - length;
}

// Both file readers validate a block only when it is requested. Offsets in
// the footer are absolute, while record buffer offsets are relative to the body.
function fileIndex(bytes: Uint8Array, start: number, limits: ReadSettings) {
  const footer = new Meta(view(bytes));
  check([3, 4].includes(footer.short(0)), 'unsupported file version');
  const info = decodeSchema(footer.table(1));
  const dictionaries = footer.vector(2, 24);
  const records = footer.vector(3, 24);
  function locate(kind: BlockKind, index: number) {
    const blocks = kind === 2 ? dictionaries : records;
    if (!Number.isInteger(index) || index < 0 || index >= blocks.length) throw new RangeError('Batch index out of range');
    const p = blocks.start + index * 24;
    const offset = size(footer.data.getBigInt64(p, true));
    const metadataLength = footer.data.getInt32(p + 8, true);
    const bodyLength = size(footer.data.getBigInt64(p + 16, true));
    const bodyStart = offset + metadataLength;
    check(offset >= 8 && metadataLength > 4 && bodyStart + bodyLength <= start, 'file block bounds');
    // Metadata length includes the legacy 4-byte or modern 8-byte prefix.
    check(metadataLength - 8 <= limits.maxMetadataBytes, 'metadata limit');
    check(bodyLength <= limits.maxBodyBytes, 'body limit');
    return { offset, metadataLength, bodyStart, bodyLength };
  }
  return { info, dictionaries, records, locate, footer };
}

function blockMessage(bytes: Uint8Array, kind: BlockKind, bodyLength: number, limits: ReadSettings) {
  const data = view(bytes);
  const first = data.getInt32(0, true);
  const prefix = first === -1 ? 8 : 4;
  check(bytes.length > prefix, 'file block metadata length');
  const length = first === -1 ? data.getInt32(4, true) : first;
  check(length > 0 && length + prefix === bytes.length, 'file block metadata length');
  check(length <= limits.maxMetadataBytes, 'metadata limit');
  const message = decodeMessage(bytes.subarray(prefix));
  check(message.kind === kind && message.length === bodyLength, 'file block header mismatch');
  return message;
}

export function fileBlocks(bytes: Uint8Array, limits: ReadSettings) {
  const end = bytes.length - 10;
  const start = footerStart(bytes.subarray(end), end, limits);
  const index = fileIndex(bytes.subarray(start, end), start, limits);
  function block(kind: BlockKind, i: number) {
    const { offset, bodyStart, bodyLength } = index.locate(kind, i);
    const message = blockMessage(bytes.subarray(offset, bodyStart), kind, bodyLength, limits);
    return { message, body: bytes.subarray(bodyStart, bodyStart + bodyLength) };
  }
  return { ...index, block };
}

interface Range { offset: number; length: number }
const empty = new Uint8Array();

type Source = IPCRangeSource | IPCReadRangeSource;

// Share the limit across header reads and all outstanding batches on this file.
// Only start as many workers as can make progress, even for very wide schemas.
function rangeReader(source: Source, concurrency: number, signal?: AbortSignal) {
  const method = 'readAt' in source ? 'readAt' : 'readRange';
  let available = concurrency;
  const waiting: (() => void)[] = [];

  async function readMany(ranges: readonly Range[]) {
    const results = new Array<Uint8Array>(ranges.length);
    let next = 0;
    let failure: { error: unknown } | undefined;
    async function worker() {
      while (!failure && next < ranges.length) {
        const i = next++;
        if (available) available--;
        else await new Promise<void>(resolve => waiting.push(resolve));
        try {
          // Another worker may have failed while we were waiting.
          if (failure) return;
          const { offset, length } = ranges[i]!;
          signal?.throwIfAborted();
          const bytes = 'readAt' in source
            ? await source.readAt(offset, length, signal)
            : await source.readRange(offset, length, signal);
          signal?.throwIfAborted();
          if (!(bytes instanceof Uint8Array)) throw new TypeError(`Expected Uint8Array from ${method}`);
          check(bytes.byteLength === length, `incorrect ${method} length`);
          results[i] = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        } catch (error) {
          // Stop issuing sibling reads and drain the ones already in flight.
          failure ??= { error };
        } finally {
          const resume = waiting.shift();
          if (resume) resume();
          else available++;
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, ranges.length) }, worker));
    // Cancellation can arrive while other requests are still draining.
    signal?.throwIfAborted();
    if (failure) throw failure.error;
    return results;
  }
  async function readAt(offset: number, length: number) {
    return length ? (await readMany([{ offset, length }]))[0]! : empty;
  }
  return { readAt, readMany };
}

// Merge adjacent buffers and their alignment padding, without bridging gaps
// occupied by other columns. Keep views of the fetched bytes, never a sparse
// allocation the size of the original record body.
export async function readBuffers(
  readMany: ReturnType<typeof rangeReader>['readMany'], start: number, length: number, ranges: Range[],
): Promise<BatchBody> {
  ranges.sort((a, b) => a.offset - b.offset);
  const groups: (Range & { first: number; last: number })[] = [];
  for (let i = 0; i < ranges.length;) {
    const first = ranges[i]!;
    let end = first.offset + first.length;
    let j = i + 1;
    while (j < ranges.length) {
      const next = ranges[j]!;
      if (next.offset > end && next.offset !== Math.ceil(end / 8) * 8) break;
      end = Math.max(end, next.offset + next.length);
      j++;
    }
    groups.push({ offset: start + first.offset, length: end - first.offset, first: i, last: j });
    i = j;
  }
  const parts = await readMany(groups);
  const buffers = new Map<number, Uint8Array>();
  for (const [i, group] of groups.entries()) {
    const base = ranges[group.first]!.offset;
    for (let j = group.first; j < group.last; j++) {
      const offset = ranges[j]!.offset;
      buffers.set(offset, parts[i]!.subarray(offset - base));
    }
  }
  return {
    length,
    subarray(offset, end) {
      if (offset === end) return empty;
      const bytes = buffers.get(offset);
      check(bytes && bytes.length >= end - offset, 'missing buffer range');
      return bytes.subarray(0, end - offset);
    },
  };
}

export async function rangeFileBlocks(source: Source, limits: ReadSettings, concurrency = 4, signal?: AbortSignal) {
  const size = source.size;
  check(Number.isSafeInteger(size) && size >= 18, 'invalid file size');
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new RangeError('maxConcurrentReads must be a positive safe integer');
  }
  const { readAt, readMany } = rangeReader(source, concurrency, signal);
  const end = size - 10;
  const markers = await readMany([{ offset: 0, length: magic.length }, { offset: end, length: 10 }]);
  check(hasMagic(markers[0]!, 0), 'missing file magic');
  const start = footerStart(markers[1]!, end, limits);
  const index = fileIndex(await readAt(start, end - start), start, limits);
  async function block(kind: BlockKind, i: number, reader: BatchReader) {
    const { offset, metadataLength, bodyStart, bodyLength } = index.locate(kind, i);
    const message = blockMessage(await readAt(offset, metadataLength), kind, bodyLength, limits);
    const body = limits.columns
      ? await readBuffers(readMany, bodyStart, bodyLength, reader.ranges(message))
      : await readAt(bodyStart, bodyLength);
    return { message, body };
  }
  return { ...index, block };
}
