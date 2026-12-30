import { bit } from './bitmap.js';
import type { DataType } from '../schema.js';
import { byteLength, writeUtf8 } from './utf8.js';
import type { Vector } from '../vector.js';

export function isByteView(type: DataType): type is 'utf8View' | 'binaryView' {
  return type === 'utf8View' || type === 'binaryView';
}

// Arrow format 1.4: each 16-byte view contains a signed length followed by
// either 12 inline bytes or a four-byte prefix, buffer index and byte offset.
export function packViews(buffers: Uint8Array[], values: ArrayLike<unknown>, utf8: boolean) {
  const views = new Uint8Array(values.length * 16);
  const fields = new DataView(views.buffer);
  buffers.push(views);
  let size = 0;
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (value == null) continue;
    let length: number;
    if (utf8 && typeof value === 'string') length = byteLength(value);
    else if (!utf8 && value instanceof Uint8Array) length = value.length;
    else throw new TypeError(utf8 ? 'Expected utf8View string' : 'Expected binaryView bytes');
    if (length > 0x7fffffff) throw new RangeError('Arrow view length exceeds int32');
    const pos = i * 16;
    fields.setInt32(pos, length, true);
    if (length <= 12) continue;
    if (size + length > 0x7fffffff) {
      buffers.push(new Uint8Array(size));
      size = 0;
    }
    fields.setInt32(pos + 8, buffers.length - 2, true);
    fields.setInt32(pos + 12, size, true);
    size += length;
  }
  if (size) buffers.push(new Uint8Array(size));
  for (let i = 0; i < values.length; i++) {
    const pos = i * 16;
    const length = fields.getInt32(pos, true);
    if (!length) continue;
    const value = values[i];
    const data = length <= 12 ? views : buffers[2 + fields.getInt32(pos + 8, true)]!;
    const start = length <= 12 ? pos + 4 : fields.getInt32(pos + 12, true);
    if (typeof value === 'string') writeUtf8(value, data, start, length);
    else data.set(value as Uint8Array, start);
    if (length > 12) views.set(data.subarray(start, start + 4), pos + 4);
  }
}

// Return true when all bytes can be forwarded directly to IPC. Valid views
// can reference the same bytes more than once or leave gaps in any buffer.
export function validateViews(buffers: readonly Uint8Array[], length: number): boolean {
  const validity = buffers[0]!, views = buffers[1]!;
  const fields = new DataView(views.buffer, views.byteOffset, views.byteLength);
  let packed = views.length === length * 16;
  let next = 2, end = 0;
  for (let i = 0; i < length; i++) {
    const pos = i * 16;
    if (validity.length && !bit(validity, i)) {
      // Null descriptors are unspecified. Clear nonzero bytes on write.
      for (let j = pos; j < pos + 16; j++) if (views[j]) packed = false;
      continue;
    }
    const size = fields.getInt32(pos, true);
    if (size < 0) throw new RangeError('Negative Arrow view length');
    if (size <= 12) {
      for (let j = pos + 4 + size; j < pos + 16; j++) {
        if (views[j]) throw new RangeError('Invalid Arrow view padding');
      }
      continue;
    }
    const index = fields.getInt32(pos + 8, true);
    const start = fields.getInt32(pos + 12, true);
    const data = buffers[2 + index];
    if (index < 0 || !data || start < 0 || start + size > data.length) {
      throw new RangeError('Arrow view outside data buffer');
    }
    for (let j = 0; j < 4; j++) {
      if (views[pos + 4 + j] !== data[start + j]) throw new RangeError('Invalid Arrow view prefix');
    }
    if (index + 2 !== next || start !== end) packed = false;
    end = start + size;
    if (end === data.length) {
      next++;
      end = 0;
    }
  }
  return packed && next === buffers.length;
}

// Rebase only descriptors. Merge overlapping and adjacent ranges so repeated
// long values still share a single payload and slices never emit unused bytes.
export function combineViews(buffers: Uint8Array[], parts: readonly Vector[], length: number) {
  const views = new Uint8Array(length * 16);
  const fields = new DataView(views.buffer);
  buffers.push(views);
  const references = new Map<Uint8Array, number[]>();
  let base = 0;
  for (const part of parts) {
    const start = part.offset * 16;
    views.set(part.buffers[1]!.subarray(start, start + part.length * 16), base);
    for (let i = 0; i < part.length; i++) {
      const pos = base + i * 16;
      if (part.nullCount && !part.isValid(i)) {
        views.fill(0, pos, pos + 16);
        continue;
      }
      if (fields.getInt32(pos, true) <= 12) continue;
      const data = part.buffers[2 + fields.getInt32(pos + 8, true)]!;
      const positions = references.get(data);
      if (positions) positions.push(pos);
      else references.set(data, [pos]);
    }
    base += part.length * 16;
  }
  const offset = (pos: number) => fields.getInt32(pos + 12, true);
  for (const [data, positions] of references) {
    positions.sort((a, b) => offset(a) - offset(b));
    let first = offset(positions[0]!), end = first;
    for (const pos of positions) {
      const start = offset(pos);
      if (start > end) {
        buffers.push(data.subarray(first, end));
        first = start;
      }
      end = Math.max(end, start + fields.getInt32(pos, true));
      fields.setInt32(pos + 8, buffers.length - 2, true);
      fields.setInt32(pos + 12, start - first, true);
    }
    buffers.push(data.subarray(first, end));
  }
}
