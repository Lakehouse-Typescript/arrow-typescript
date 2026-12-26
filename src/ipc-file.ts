import type { BatchBody, BatchReader } from './ipc-batch.js';
import { check, decodeMessage, decodeSchema, Meta, size, view } from './ipc-metadata.js';
import type { readLimits } from './ipc-options.js';
import type { IPCRangeSource } from './ipc-read.js';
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

type ReadAt = (offset: number, length: number) => Promise<Uint8Array>;
const empty = new Uint8Array();

// Merge adjacent buffers and their alignment padding, without bridging gaps
// occupied by other columns. Keep views of the fetched bytes, never a sparse
// allocation the size of the original record body.
async function readBuffers(
  readAt: ReadAt, start: number, length: number, ranges: { offset: number; length: number }[],
): Promise<BatchBody> {
  ranges.sort((a, b) => a.offset - b.offset);
  const buffers = new Map<number, Uint8Array>();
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
    const bytes = await readAt(start + first.offset, end - first.offset);
    for (; i < j; i++) {
      const offset = ranges[i]!.offset;
      buffers.set(offset, bytes.subarray(offset - first.offset));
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

export async function rangeFileBlocks(source: IPCRangeSource, limits: ReadSettings) {
  const size = source.size;
  check(Number.isSafeInteger(size) && size >= 18, 'invalid file size');
  async function readAt(offset: number, length: number) {
    if (!length) return empty;
    const bytes = await source.readAt(offset, length);
    if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected Uint8Array from readAt');
    check(bytes.byteLength === length, 'incorrect readAt length');
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  const end = size - 10;
  const [head, trailer] = await Promise.all([readAt(0, magic.length), readAt(end, 10)]);
  check(hasMagic(head, 0), 'missing file magic');
  const start = footerStart(trailer, end, limits);
  const index = fileIndex(await readAt(start, end - start), start, limits);
  async function block(kind: BlockKind, i: number, reader: BatchReader) {
    const { offset, metadataLength, bodyStart, bodyLength } = index.locate(kind, i);
    const message = blockMessage(await readAt(offset, metadataLength), kind, bodyLength, limits);
    const body = limits.columns
      ? await readBuffers(readAt, bodyStart, bodyLength, reader.ranges(message.header, bodyLength, kind === 2))
      : await readAt(bodyStart, bodyLength);
    return { message, body };
  }
  return { ...index, block };
}
