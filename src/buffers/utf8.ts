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
  private readonly source: DataView;
  private bytes = new DataView(new ArrayBuffer(cacheSize * this.stride));
  private readonly lengths = new Uint8Array(cacheSize);
  private readonly values: string[] = [];
  hits = 0;

  constructor(data: Uint8Array) {
    this.source = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }

  read(data: Uint8Array, start: number, end: number): string {
    const length = end - start;
    // Keep a snapshot of the bytes that produced each string. Comparing two
    // offsets into the same borrowed buffer can miss an edit at either offset.
    if (length > this.stride) {
      while (this.stride < length) this.stride *= 2;
      this.bytes = new DataView(new ArrayBuffer(cacheSize * this.stride));
      this.lengths.fill(0);
    }
    // The first and last words overlap for labels shorter than eight bytes.
    // Both reads stay inside the value, even at an unaligned buffer boundary.
    const first = this.source.getUint32(start), last = this.source.getUint32(end - 4);
    const middle = length > 8 ? this.source.getUint16(start + (length >>> 1)) : 0;
    const hash = (first >>> 24) * 31 + first + (last >>> 8) * 13 + last + (middle >>> 8) * 17 + middle;
    const slot = (hash + length) & (cacheSize - 1);
    const previous = slot * this.stride;
    if (this.lengths[slot] === length && this.bytes.getUint32(previous) === first &&
        this.bytes.getUint32(previous + length - 4) === last) {
      let i = 4;
      while (i < length - 4 && this.bytes.getUint32(previous + i) === this.source.getUint32(start + i)) { i += 4; }
      if (i >= length - 4) {
        this.hits++;
        return this.values[slot]!;
      }
    }
    const value = decodeUtf8(data, start, end);
    this.bytes.setUint32(previous, first);
    for (let i = 4; i < length - 4; i += 4) { this.bytes.setUint32(previous + i, this.source.getUint32(start + i)); }
    this.bytes.setUint32(previous + length - 4, last);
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
    if (read === text.length) { return pos + written; }
    // Even with an exact-size destination the encoder can stop at a code point boundary.
    text = text.slice(read);
    pos += written;
    length -= written;
  }
  if (length === text.length) {
    for (let j = 0; j < length; ++j) data[pos + j] = text.charCodeAt(j);
    return pos + length;
  }
  return writeShort(text, data, pos);
}

// With space for three bytes per UTF-16 code unit, short labels can be
// written directly without counting bytes in a separate pass.
function writeShort(text: string, data: Uint8Array, pos: number) {
  // Copy likely ASCII labels without branching on every character. If any
  // high bit was set, rewrite the entire value before advancing the offset.
  if (text.charCodeAt(0) < 128) {
    let mask = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      mask |= c;
      data[pos + i] = c;
    }
    if (mask < 128) { return pos + text.length; }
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
  return pos;
}

// Read each slot once. An accessor can change between sizing and encoding.
// Stage short labels in pages. Keep references to longer strings and binary
// values so large payloads can be written directly to the final buffer.
export function packBytes(values: ArrayLike<unknown>, utf8: boolean, large: boolean,
  sample?: { index: number; value: unknown }) {
  const length = values.length;
  const offsets = large ? new BigInt64Array(length + 1) : new Int32Array(length + 1);
  const parts: (string | Uint8Array)[] = [];
  let page = new Uint8Array(), valid = new Uint8Array();
  let size = 0, pos = 0, nullCount = 0;
  const first = sample?.index ?? -1;
  for (let i = 0; i < length; i++) {
    let value: unknown;
    if (i > first) { value = values[i]; }
    else if (i === first) { value = sample!.value; }
    if (value == null) {
      if (!nullCount) {
        valid = new Uint8Array(Math.ceil(length / 8)).fill(255);
        if (length & 7) { valid[valid.length - 1]! &= (1 << (length & 7)) - 1; }
      }
      valid[i >>> 3]! &= ~(1 << (i & 7));
      nullCount++;
    } else if (utf8 && typeof value === 'string' && value.length <= 64) {
      const reserve = value.length * 3;
      if (pos + reserve > page.length) {
        if (pos) { parts.push(page.subarray(0, pos)); }
        // Aim for eight bytes per remaining row, capped at a 64 KiB page.
        page = new Uint8Array(Math.max(reserve, Math.min(65536, (length - i) * 8)));
        pos = 0;
      }
      const start = pos;
      pos = writeShort(value, page, pos);
      size += pos - start;
    } else if (utf8 && typeof value === 'string') {
      if (pos) {
        parts.push(page.subarray(0, pos));
        page = page.subarray(pos);
        pos = 0;
      }
      parts.push(value);
      size += byteLength(value);
    } else if (!utf8 && value instanceof Uint8Array) {
      parts.push(value);
      size += value.length;
    } else { throw new TypeError(utf8 ? 'Expected utf8' : 'Expected binary'); }
    if (!Number.isSafeInteger(size) || (!large && size > 0x7fffffff)) { throw new RangeError('Arrow offset exceeds range'); }
    offsets[i + 1] = large ? BigInt(size) : size;
  }
  return { valid, nullCount, offsets, data: joinBytes(parts, page, pos, size) };
}

function joinBytes(parts: (string | Uint8Array)[], page: Uint8Array, pos: number, size: number) {
  if (!parts.length && pos === page.length) { return page; }
  const data = new Uint8Array(size);
  let start = 0;
  for (const part of parts) {
    if (typeof part === 'string') { start = writeUtf8(part, data, start, size - start); }
    else {
      data.set(part, start);
      start += part.length;
    }
  }
  if (pos) { data.set(page.subarray(0, pos), start); }
  return data;
}
