// A whole IPC file can start at an odd byte offset inside a larger buffer.
// Slices reuse the original byte view, so key by that view (not the file)
// and keep the aligned copy only as long as the view is reachable.
const copies = new WeakMap<Uint8Array, Uint8Array>();

export function aligned(bytes: Uint8Array, width: number, count: number): Uint8Array {
  if (bytes.byteOffset % width === 0) return bytes;
  const length = count * width;
  let copy = copies.get(bytes);
  if (!copy || copy.length < length) {
    copy = new Uint8Array(bytes.subarray(0, length));
    copies.set(bytes, copy);
  }
  return copy;
}
