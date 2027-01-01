import type { BatchReader } from './ipc-batch.js';
import { check, decodeMessage, decodeSchema, Meta, size, view } from './ipc-metadata.js';
import { checkReadLimit, type readLimits } from './ipc-options.js';
import type { IPCFileInput, IPCFileReadOptions } from './ipc-read.js';
import { rangeReader } from './ipc-ranges.js';
import { magic } from './ipc-write.js';

type ReadSettings = ReturnType<typeof readLimits>;
type BlockKind = 2 | 3;

export function hasMagic(bytes: Uint8Array, offset: number) {
  return magic.every((value, i) => bytes[offset + i] === value);
}

function footerStart(trailer: Uint8Array, end: number, limits: ReadSettings) {
  check(end >= 8 && hasMagic(trailer, 4), 'missing file trailer');
  const length = view(trailer).getInt32(0, true);
  checkReadLimit('maxMetadataBytes', length, limits.maxMetadataBytes, 'footer metadata limit');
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
    checkReadLimit('maxMetadataBytes', metadataLength - 8, limits.maxMetadataBytes);
    checkReadLimit('maxBodyBytes', bodyLength, limits.maxBodyBytes);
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
  checkReadLimit('maxMetadataBytes', length, limits.maxMetadataBytes);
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

export async function rangeFileBlocks(input: IPCFileInput, limits: ReadSettings, options: IPCFileReadOptions) {
  const { readAt, readMany, readBody, size } = rangeReader(input, limits, options);
  check(Number.isSafeInteger(size) && size >= 18, 'invalid file size');
  const end = size - 10;
  const markers = await readMany([{ offset: 0, length: magic.length }, { offset: end, length: 10 }]);
  check(hasMagic(markers[0]!, 0), 'missing file magic');
  const start = footerStart(markers[1]!, end, limits);
  const index = fileIndex(await readAt(start, end - start), start, limits);
  async function block(kind: BlockKind, i: number, reader: BatchReader) {
    const { offset, metadataLength, bodyStart, bodyLength } = index.locate(kind, i);
    const message = blockMessage(await readAt(offset, metadataLength), kind, bodyLength, limits);
    const body = await readBody(bodyStart, message, reader);
    return { message, body };
  }
  return { ...index, block };
}
