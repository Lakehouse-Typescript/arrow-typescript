const ones = new Uint8Array(256);
for (let i = 1; i < 256; i++) ones[i] = ones[i >>> 1]! + (i & 1);

export function bit(data: Uint8Array, i: number) {
  return !!(data[i >>> 3]! & (1 << (i & 7)));
}

export function setBit(data: Uint8Array, i: number) {
  const index = i >>> 3;
  data[index] = data[index]! | (1 << (i & 7));
}

export function countValid(data: Uint8Array, start: number, length: number): number {
  const end = start + length;
  let count = 0;
  while (start < end && (start & 7)) count += +bit(data, start++);
  let byte = start >>> 3;
  const stop = end >>> 3;
  for (; byte < stop; byte++) count += ones[data[byte]!]!;
  if (start < end && (end & 7)) count += ones[data[stop]! & ((1 << (end & 7)) - 1)]!;
  return count;
}

/** Append to a zero-filled bitmap. Preserve preceding bits in a partial byte. */
export function appendBits(out: Uint8Array, base: number, input: Uint8Array | undefined, start: number, length: number) {
  let i = 0;
  while (i < length && ((base + i) & 7)) {
    if (!input || bit(input, start + i)) setBit(out, base + i);
    i++;
  }
  const bytes = (length - i) >>> 3;
  if (bytes) {
    const dest = (base + i) >>> 3;
    const src = (start + i) >>> 3;
    const shift = (start + i) & 7;
    if (!input) out.fill(255, dest, dest + bytes);
    else if (!shift) out.set(input.subarray(src, src + bytes), dest);
    else for (let j = 0; j < bytes; j++) {
      out[dest + j] = (input[src + j]! >>> shift) | (input[src + j + 1]! << (8 - shift));
    }
    i += bytes * 8;
  }
  for (; i < length; i++) if (!input || bit(input, start + i)) setBit(out, base + i);
}
