const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// Short ASCII values are common in identifier and status columns. Multibyte
// sequences always go through the validating decoder, including an initial BOM.
export function decodeUtf8(data: Uint8Array, start: number, end: number) {
  if (end - start <= 16) {
    let text = '';
    for (let i = start; i < end; i++) {
      const c = data[i]!;
      if (c >= 128) return decoder.decode(data.subarray(start, end));
      text += String.fromCharCode(c);
    }
    return text;
  }
  return decoder.decode(data.subarray(start, end));
}

// Repeated labels often arrive as plain UTF-8. Keep a small direct-mapped
// cache and compare the bytes on every hit, including colliding prefixes.
const cacheSize = 128;
export class Utf8Cache {
  private readonly starts = new Float64Array(cacheSize);
  private readonly lengths = new Uint8Array(cacheSize);
  private readonly values: string[] = [];
  hits = 0;

  read(data: Uint8Array, start: number, end: number): string {
    const length = end - start;
    const slot = (data[start]! * 31 + data[end - 2]! * 13 + data[end - 1]! + length) & (cacheSize - 1);
    if (this.lengths[slot] === length) {
      const previous = this.starts[slot]!;
      let i = 0;
      while (i < length && data[previous + i] === data[start + i]) i++;
      if (i === length) {
        this.hits++;
        return this.values[slot]!;
      }
    }
    const value = decodeUtf8(data, start, end);
    this.starts[slot] = start;
    this.lengths[slot] = length;
    this.values[slot] = value;
    return value;
  }
}

function byteLength(text: string) {
  let length = text.length;
  for (let i = 0; i < text.length; ++i) {
    const c = text.charCodeAt(i);
    if (c < 128) continue;
    if (c < 2048) length++;
    else {
      length += 2;
      // A pair occupies four bytes. An isolated surrogate becomes U+FFFD.
      if (c >= 0xd800 && c <= 0xdbff && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) i++;
    }
  }
  return length;
}

// Two passes let us allocate the payload exactly once. Each string keeps its
// own encoding boundary even if adjacent strings end and start in surrogates.
export function packBytes(values: ArrayLike<unknown>, utf8: boolean, large: boolean) {
  const offsets = large ? new BigInt64Array(values.length + 1) : new Int32Array(values.length + 1);
  let size = 0;
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (value != null) {
      if (utf8 && typeof value === 'string') size += byteLength(value);
      else if (!utf8 && value instanceof Uint8Array) size += value.length;
      else throw new TypeError(utf8 ? 'Expected utf8' : 'Expected binary');
      if (!Number.isSafeInteger(size) || (!large && size > 0x7fffffff)) throw new RangeError('Arrow offset exceeds range');
    }
    offsets[i + 1] = large ? BigInt(size) : size;
  }
  const data = new Uint8Array(size);
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (value == null) continue;
    const start = Number(offsets[i]);
    if (typeof value === 'string') {
      const end = Number(offsets[i + 1]);
      if (end - start === value.length && value.length <= 64) {
        for (let j = 0; j < value.length; ++j) data[start + j] = value.charCodeAt(j);
      } else encoder.encodeInto(value, data.subarray(start, end));
    } else data.set(value as Uint8Array, start);
  }
  return { offsets, data };
}
