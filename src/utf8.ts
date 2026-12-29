const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// Short ASCII values are common in identifier and status columns. Multibyte
// sequences always go through the validating decoder, including an initial BOM.
export function decodeUtf8(data: Uint8Array, start: number, end: number) {
  if (start === end) return '';
  if (end - start <= 16 && data[start]! < 128) {
    let text = '';
    let i = start;
    // Check all eight high bits before constructing an ASCII string.
    for (; i + 8 <= end; i += 8) {
      const a = data[i]!, b = data[i + 1]!, c = data[i + 2]!, d = data[i + 3]!;
      const e = data[i + 4]!, f = data[i + 5]!, g = data[i + 6]!, h = data[i + 7]!;
      if ((a | b | c | d | e | f | g | h) >= 128) return decoder.decode(data.subarray(start, end));
      text += String.fromCharCode(a, b, c, d, e, f, g, h);
    }
    if (i + 4 <= end) {
      const a = data[i]!, b = data[i + 1]!, c = data[i + 2]!, d = data[i + 3]!;
      if ((a | b | c | d) >= 128) return decoder.decode(data.subarray(start, end));
      text += String.fromCharCode(a, b, c, d);
      i += 4;
    }
    for (; i < end; i++) {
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
  static readonly maxLength = 64;
  private stride = 8;
  private bytes = new Uint8Array(cacheSize * this.stride);
  private readonly lengths = new Uint8Array(cacheSize);
  private readonly values: string[] = [];
  hits = 0;

  read(data: Uint8Array, start: number, end: number): string {
    const length = end - start;
    // Keep a snapshot of the bytes that produced each string. Comparing two
    // offsets into the same borrowed buffer can miss an edit at either offset.
    if (length > this.stride) {
      while (this.stride < length) this.stride *= 2;
      this.bytes = new Uint8Array(cacheSize * this.stride);
      this.lengths.fill(0);
    }
    const slot = (data[start]! * 31 + data[end - 2]! * 13 + data[end - 1]! + length) & (cacheSize - 1);
    const previous = slot * this.stride;
    if (this.lengths[slot] === length) {
      let i = 0;
      while (i < length && this.bytes[previous + i] === data[start + i]) i++;
      if (i === length) {
        this.hits++;
        return this.values[slot]!;
      }
    }
    const value = decodeUtf8(data, start, end);
    for (let i = 0; i < length; i++) this.bytes[previous + i] = data[start + i]!;
    this.lengths[slot] = length;
    this.values[slot] = value;
    return value;
  }
}

export function byteLength(text: string) {
  let length = text.length;
  // An ASCII prefix already has the correct byte count.
  let i = 0;
  while (i + 4 <= text.length && (text.charCodeAt(i) | text.charCodeAt(i + 1) |
    text.charCodeAt(i + 2) | text.charCodeAt(i + 3)) < 128) i += 4;
  for (; i < text.length; ++i) {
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

// Avoid creating a destination view and invoking encodeInto for each short label.
export function writeUtf8(text: string, data: Uint8Array, pos: number, length: number) {
  if (text.length > 64) {
    const { read, written } = encoder.encodeInto(text, data.subarray(pos, pos + length));
    if (read === text.length) return;
    // Even with an exact-size destination the encoder can stop at a code point boundary.
    text = text.slice(read);
    pos += written;
    length -= written;
  }
  if (length === text.length) {
    for (let j = 0; j < length; ++j) data[pos + j] = text.charCodeAt(j);
    return;
  }
  for (let i = 0; i < text.length; i++) {
    const c = text.codePointAt(i)!;
    if (c < 128) data[pos++] = c;
    else if (c < 2048) {
      data[pos++] = 0xc0 | (c >>> 6);
      data[pos++] = 0x80 | (c & 63);
    } else {
      // codePointAt combines valid pairs. Replace any unpaired surrogate as TextEncoder does.
      const code = c >= 0xd800 && c <= 0xdfff ? 0xfffd : c;
      if (code > 0xffff) {
        i++;
        data[pos++] = 0xf0 | (code >>> 18);
        data[pos++] = 0x80 | ((code >>> 12) & 63);
      } else data[pos++] = 0xe0 | (code >>> 12);
      data[pos++] = 0x80 | ((code >>> 6) & 63);
      data[pos++] = 0x80 | (code & 63);
    }
  }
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
      writeUtf8(value, data, start, Number(offsets[i + 1]) - start);
    } else data.set(value as Uint8Array, start);
  }
  return { offsets, data };
}
