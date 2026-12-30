import { bit } from './buffers/bitmap.js';
import type { DataType } from './schema.js';
import type { Vector } from './vector.js';

type ListView = Extract<DataType, { kind: 'listView' | 'largeListView' }>;
export function isListView(type: DataType): type is ListView {
  return typeof type === 'object' && (type.kind === 'listView' || type.kind === 'largeListView');
}

export function listViewWidth(type: ListView) {
  return type.kind === 'largeListView' ? 8 : 4;
}

function column(bytes: Uint8Array, width: number) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return width === 8 ? (i: number) => Number(view.getBigInt64(i * 8, true)) : (i: number) => view.getInt32(i * 4, true);
}

export function listViewRanges(buffers: readonly Uint8Array[], width: number) {
  const start = column(buffers[1]!, width), size = column(buffers[2]!, width);
  return (i: number) => ({ start: start(i), size: size(i) });
}

// Every descriptor, including one masked by a null, must be in bounds.
export function validateListView(type: ListView, buffers: readonly Uint8Array[], length: number, childLength: number) {
  const width = listViewWidth(type);
  const range = listViewRanges(buffers, width);
  let packed = buffers[1]!.length === width * length && buffers[2]!.length === width * length;
  let end = 0;
  for (let i = 0; i < length; i++) {
    const { start, size } = range(i);
    if (start < 0 || size < 0 || start + size > childLength) throw new RangeError('Arrow list view outside child');
    if (start !== end || (size && buffers[0]!.length && !bit(buffers[0]!, i))) packed = false;
    end = start + size;
  }
  return packed && end === childLength;
}

export function listViewBuffers(width: number, length: number) {
  const offsets = new Uint8Array(length * width), sizes = new Uint8Array(length * width);
  const starts = new DataView(offsets.buffer), counts = new DataView(sizes.buffer);
  function set(i: number, start: number, size: number) {
    if (start + size > 0x7fffffff) throw new RangeError('Arrow list view child exceeds int32 length');
    if (width === 8) {
      starts.setBigInt64(i * 8, BigInt(start), true);
      counts.setBigInt64(i * 8, BigInt(size), true);
    } else {
      starts.setInt32(i * 4, start, true);
      counts.setInt32(i * 4, size, true);
    }
  }
  return { offsets, sizes, set };
}

// Merge overlapping child ranges in physical order. A shared list stays
// shared, and slices only serialize elements referenced by their own rows.
export function combineListViews(type: ListView, buffers: Uint8Array[], parts: readonly Vector[], length: number) {
  const width = listViewWidth(type);
  const output = listViewBuffers(width, length);
  buffers.push(output.offsets, output.sizes);
  const byChild = new Map<Vector, { start: number; size: number; row: number }[]>();
  let row = 0;
  for (const part of parts) {
    const child = part.children[0]!;
    const ranges = byChild.get(child) ?? [];
    byChild.set(child, ranges);
    const range = listViewRanges(part.buffers, width);
    for (let i = 0; i < part.length; i++, row++) {
      if (!part.isValid(i)) continue;
      const { start, size } = range(i + part.offset);
      if (size) ranges.push({ start, size, row });
    }
  }
  const slices: Vector[] = [];
  let base = 0;
  for (const [child, ranges] of byChild) {
    ranges.sort((a, b) => a.start - b.start);
    let first = 0, end = 0;
    for (const { start, size, row } of ranges) {
      if (start > end) {
        if (end > first) slices.push(child.slice(first, end));
        base += end - first;
        first = start;
      }
      output.set(row, base + start - first, size);
      end = Math.max(end, start + size);
    }
    if (end > first) slices.push(child.slice(first, end));
    base += end - first;
  }
  return slices;
}
