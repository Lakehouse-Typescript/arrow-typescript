import { BatchReader } from './ipc-batch.js';
import { check, decodeMessage, decodeSchema, view } from './ipc-metadata.js';
import { checkReadLimit, readLimits } from './ipc-options.js';
import { rangeReader } from './ipc-ranges.js';
import type { AsyncIPCRangeStream, IPCFileInput, IPCRangeStreamReadOptions } from './ipc-read.js';

// A stored stream has no footer. Follow its headers in order to maintain the
// dictionary state at each record, jumping directly over unprojected bodies.
export async function readRangeStream(
  input: IPCFileInput, options: IPCRangeStreamReadOptions,
): Promise<AsyncIPCRangeStream> {
  const { requireEndMarker = false } = options;
  if (typeof requireEndMarker !== 'boolean') {
    throw new TypeError('Expected a boolean requireEndMarker');
  }
  const stop = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
  signal.throwIfAborted();
  const limits = readLimits(options);
  const { size, readAt, readBody } = rangeReader(input, limits, { ...options, signal });
  check(Number.isSafeInteger(size) && size >= 0, 'invalid stream size');
  let offset = 0;

  async function nextHeader() {
    signal.throwIfAborted();
    if (offset === size) {
      check(!requireEndMarker, 'missing stream end marker');
      return;
    }
    // One read for a modern prefix. Legacy messages supply the first four
    // metadata bytes here instead. Never request bytes past the pinned size.
    const remaining = size - offset;
    check(remaining >= 4, 'truncated stream');
    const prefix = await readAt(offset, Math.min(8, remaining));
    const first = view(prefix).getInt32(0, true);
    const width = first === -1 ? 8 : 4;
    check(remaining >= width, 'truncated stream');
    const length = view(prefix).getInt32(width - 4, true);
    if (!length) {
      check(remaining === width, 'trailing bytes after stream');
      return;
    }
    check(length >= 4, 'invalid metadata length');
    checkReadLimit('maxMetadataBytes', length, limits.maxMetadataBytes);
    check(length <= remaining - width, 'truncated stream');
    const data = await readAt(offset + 8, length + width - 8);
    let header = data;
    if (width === 4) {
      header = new Uint8Array(length);
      header.set(prefix.subarray(4));
      header.set(data, 4);
    }
    const message = decodeMessage(header);
    offset += width + length;
    checkReadLimit('maxBodyBytes', message.length, limits.maxBodyBytes);
    check(message.length <= size - offset, 'truncated stream');
    return message;
  }

  const first = await nextHeader();
  check(first, 'missing schema');
  check(first.kind === 1 && !first.length, 'expected schema');
  const info = decodeSchema(first.header);
  const reader = new BatchReader(info, limits);
  async function* readBatches() {
    for (let message = await nextHeader(); message; message = await nextHeader()) {
      check(message.kind !== 1, 'unexpected schema');
      const body = await readBody(offset, message, reader);
      signal.throwIfAborted();
      offset += message.length;
      if (message.kind === 2) {
        reader.dictionary(message, body, 'stream');
      } else {
        yield reader.batch(message, body);
      }
    }
  }
  const batches = readBatches();
  async function close() {
    stop.abort();
    await batches.return(undefined);
  }
  return {
    schema: reader.schema,
    sourceSchema: info.schema,
    batches,
    close,
    [Symbol.asyncDispose]: close,
  };
}
