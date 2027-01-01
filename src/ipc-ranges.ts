import type { BatchBody, BatchReader } from './ipc-batch.js';
import { check, type decodeMessage } from './ipc-metadata.js';
import { checkReadLimit, type readLimits } from './ipc-options.js';
import type { IPCFileInput, IPCFileReadOptions, IPCRangeSource, IPCReadRangeSource } from './ipc-read.js';

function asRangeSource(input: IPCFileInput): IPCRangeSource | IPCReadRangeSource {
  if ('size' in input) {
    return input;
  }
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  return {
    size: bytes.byteLength,
    readRange: (offset, length) => bytes.subarray(offset, offset + length),
  };
}

interface Range { offset: number; length: number }
const empty = new Uint8Array();

// Share the concurrency limit across headers and all outstanding batches on this source.
export function rangeReader(input: IPCFileInput, limits: ReturnType<typeof readLimits>, options: IPCFileReadOptions) {
  const { maxConcurrentReads: concurrency = 4, maxProjectedBytes = limits.maxBodyBytes, signal } = options;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new RangeError('maxConcurrentReads must be a positive safe integer');
  }
  if (!Number.isSafeInteger(maxProjectedBytes) || maxProjectedBytes < 0) {
    throw new RangeError('maxProjectedBytes must be a nonnegative safe integer');
  }
  const source = asRangeSource(input);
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
        if (available) {
          available--;
        } else {
          await new Promise<void>(resolve => waiting.push(resolve));
        }
        try {
          // Another worker may have failed while we were waiting.
          if (failure) {
            return;
          }
          const { offset, length } = ranges[i]!;
          signal?.throwIfAborted();
          const bytes = 'readAt' in source
            ? await source.readAt(offset, length, signal)
            : await source.readRange(offset, length, signal);
          signal?.throwIfAborted();
          if (!(bytes instanceof Uint8Array)) {
            throw new TypeError(`Expected Uint8Array from ${method}`);
          }
          check(bytes.byteLength === length, `incorrect ${method} length`);
          results[i] = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        } catch (error) {
          // Stop issuing sibling reads and drain the ones already in flight.
          failure ??= { error };
        } finally {
          const resume = waiting.shift();
          if (resume) {
            resume();
          } else {
            available++;
          }
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, ranges.length) }, worker));
    // Cancellation can arrive while other requests are still draining.
    signal?.throwIfAborted();
    if (failure) {
      throw failure.error;
    }
    return results;
  }
  async function readAt(offset: number, length: number) {
    return length ? (await readMany([{ offset, length }]))[0]! : empty;
  }
  async function readBody(start: number, message: ReturnType<typeof decodeMessage>, reader: BatchReader) {
    if (limits.columns) {
      return readBuffers(readMany, start, message.length, reader.ranges(message), maxProjectedBytes);
    }
    checkReadLimit('maxProjectedBytes', message.length, maxProjectedBytes);
    return readAt(start, message.length);
  }
  return { size: source.size, readAt, readMany, readBody };
}

// Merge adjacent buffers and their alignment padding, without bridging gaps
// occupied by other columns. Keep views of the fetched bytes, never a sparse
// allocation the size of the original record body.
export async function readBuffers(
  readMany: ReturnType<typeof rangeReader>['readMany'], start: number, length: number, ranges: Range[],
  maxProjectedBytes = length,
): Promise<BatchBody> {
  let projectedBytes = 0;
  ranges.sort((a, b) => a.offset - b.offset);
  const groups: (Range & { first: number; last: number })[] = [];
  for (let i = 0; i < ranges.length;) {
    const first = ranges[i]!;
    let end = first.offset + first.length;
    let j = i + 1;
    while (j < ranges.length) {
      const next = ranges[j]!;
      if (next.offset > end && next.offset !== Math.ceil(end / 8) * 8) {
        break;
      }
      end = Math.max(end, next.offset + next.length);
      j++;
    }
    projectedBytes += end - first.offset;
    checkReadLimit('maxProjectedBytes', projectedBytes, maxProjectedBytes);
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
      if (offset === end) {
        return empty;
      }
      const bytes = buffers.get(offset);
      check(bytes && bytes.length >= end - offset, 'missing buffer range');
      return bytes.subarray(0, end - offset);
    },
  };
}
