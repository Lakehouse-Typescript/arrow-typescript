// The Arrow metadata subset of FlatBuffers. Reserve each table before writing
// its children so all references are forward offsets from the referencing slot.
type Target = (writer: Writer) => number;
type Scalar = { width: 1 | 2 | 4; value: number } | { width: 8; value: bigint };
type Slot = Scalar | Target | undefined;

export const byte = (value: number): Scalar => ({ width: 1, value });
export const short = (value: number): Scalar => ({ width: 2, value });
export const int = (value: number): Scalar => ({ width: 4, value });
export const long = (value: number | bigint): Scalar => ({ width: 8, value: BigInt(value) });
const encoder = new TextEncoder();
const align = (n: number, width: number) => Math.ceil(n / width) * width;

class Writer {
  bytes = new Uint8Array(256);
  data = new DataView(this.bytes.buffer);
  length = 4; // root reference

  reserve(size: number, alignment: number, prefix = 0): number {
    const pos = align(this.length + prefix, alignment) - prefix;
    const end = pos + size;
    if (end > 0x7fffffff) throw new RangeError('IPC metadata exceeds 2 GiB');
    if (end > this.bytes.length) {
      const buffer = new Uint8Array(Math.max(this.bytes.length * 2, end));
      buffer.set(this.bytes);
      this.bytes = buffer;
      this.data = new DataView(buffer.buffer);
    }
    this.length = end;
    return pos;
  }

  reference(pos: number, target: Target) {
    const start = target(this);
    // Writing the target may have grown the buffer and replaced the DataView.
    this.data.setUint32(pos, start - pos, true);
  }
}

export function encode(root: Target): Uint8Array {
  const writer = new Writer();
  writer.reference(0, root);
  writer.reserve(0, 8);
  return writer.bytes.subarray(0, writer.length);
}

export function table(...slots: Slot[]): Target {
  return w => {
    const vtable = w.reserve(4 + 2 * slots.length, 2);
    const start = w.reserve(4, 4);
    w.data.setInt32(start, start - vtable, true);
    w.data.setUint16(vtable, 4 + 2 * slots.length, true);
    for (let i = 0; i < slots.length; ++i) {
      const slot = slots[i];
      if (!slot) continue;
      const width = typeof slot === 'function' ? 4 : slot.width;
      const pos = w.reserve(width, width);
      w.data.setUint16(vtable + 4 + i * 2, pos - start, true);
      if (typeof slot === 'function') continue;
      switch (slot.width) {
        case 1: w.data.setUint8(pos, slot.value); break;
        case 2: w.data.setInt16(pos, slot.value, true); break;
        case 4: w.data.setInt32(pos, slot.value, true); break;
        case 8: w.data.setBigInt64(pos, slot.value, true); break;
      }
    }
    w.data.setUint16(vtable + 2, w.length - start, true);
    for (let i = 0; i < slots.length; ++i) {
      const slot = slots[i];
      if (typeof slot === 'function') {
        w.reference(start + w.data.getUint16(vtable + 4 + i * 2, true), slot);
      }
    }
    return start;
  };
}

export function string(value: string): Target {
  return w => {
    const bytes = encoder.encode(value);
    const start = w.reserve(4 + bytes.length + 1, 4);
    w.data.setUint32(start, bytes.length, true);
    w.bytes.set(bytes, start + 4);
    return start;
  };
}

export function references(items: readonly Target[]): Target {
  return w => {
    const start = w.reserve(4 + 4 * items.length, 4);
    w.data.setUint32(start, items.length, true);
    items.forEach((item, i) => w.reference(start + 4 + i * 4, item));
    return start;
  };
}

export function structs<T>(items: readonly T[], width: number, write: (view: DataView, pos: number, item: T) => void): Target {
  return w => {
    const start = w.reserve(4 + width * items.length, 8, 4);
    w.data.setUint32(start, items.length, true);
    items.forEach((item, i) => write(w.data, start + 4 + i * width, item));
    return start;
  };
}
