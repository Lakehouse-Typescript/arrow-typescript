import { check, view } from '../ipc-metadata.js';

// LZ4 frames use seed-zero XXH32 for descriptor, block and content checksums.
function checksum(bytes: Uint8Array) {
  const p1 = 0x9e3779b1, p2 = 0x85ebca77, p3 = 0xc2b2ae3d, p4 = 0x27d4eb2f, p5 = 0x165667b1;
  const rot = (n: number, bits: number) => (n << bits) | (n >>> (32 - bits));
  const data = view(bytes);
  let pos = 0, h = p5;
  if (bytes.length >= 16) {
    const lanes = [p1 + p2, p2, 0, -p1];
    while (pos + 16 <= bytes.length) {
      for (let i = 0; i < 4; i++, pos += 4) {
        const sum = lanes[i]! + Math.imul(data.getUint32(pos, true), p2);
        lanes[i] = Math.imul(rot(sum, 13), p1);
      }
    }
    h = rot(lanes[0]!, 1) + rot(lanes[1]!, 7) + rot(lanes[2]!, 12) + rot(lanes[3]!, 18);
  }
  h += bytes.length;
  for (; pos + 4 <= bytes.length; pos += 4) {
    h = Math.imul(rot(h + Math.imul(data.getUint32(pos, true), p3), 17), p4);
  }
  for (; pos < bytes.length; pos++) h = Math.imul(rot(h + Math.imul(bytes[pos]!, p5), 11), p1);
  h = Math.imul(h ^ (h >>> 15), p2);
  h = Math.imul(h ^ (h >>> 13), p3);
  return (h ^ (h >>> 16)) >>> 0;
}

const magic = 0x184d2204;
const blockSize = 65536;

// Most literal runs are short. Avoid allocating a subarray for every match.
function copyLiterals(input: Uint8Array, start: number, output: Uint8Array, pos: number, count: number) {
  if (count >= 16) output.set(input.subarray(start, start + count), pos);
  else for (let i = 0; i < count; i++) output[pos + i] = input[start + i]!;
}

function decodeBlock(bytes: Uint8Array, output: Uint8Array, pos: number, minimum: number, limit: number) {
  let index = 0;
  function length(n: number) {
    if (n === 15) {
      let extra: number;
      do {
        check(index < bytes.length, 'truncated LZ4 length');
        extra = bytes[index++]!;
        n += extra;
      } while (extra === 255);
    }
    return n;
  }
  while (index < bytes.length) {
    const token = bytes[index++]!;
    const literals = length(token >>> 4);
    check(index + literals <= bytes.length && pos + literals <= limit, 'LZ4 literal bounds');
    copyLiterals(bytes, index, output, pos, literals);
    index += literals;
    pos += literals;
    if (index === bytes.length) return pos;
    check(index + 2 <= bytes.length, 'missing LZ4 distance');
    const distance = bytes[index]! | (bytes[index + 1]! << 8);
    index += 2;
    const count = 4 + length(token & 15);
    check(distance > 0 && pos - distance >= minimum && pos + count <= limit, 'LZ4 match bounds');
    const source = pos - distance;
    if (count < 64) {
      for (let i = 0; i < count; i++) output[pos + i] = output[source + i]!;
    } else if (distance === 1) {
      output.fill(output[source]!, pos, pos + count);
    } else {
      // An overlapping match repeats its prefix. Each copy doubles the
      // available prefix without reading bytes we haven't produced yet.
      let copied = 0;
      while (copied < count) {
        const n = Math.min(distance + copied, count - copied);
        output.copyWithin(pos + copied, source, source + n);
        copied += n;
      }
    }
    pos += count;
  }
  throw new RangeError('Incomplete LZ4 block');
}

export function decodeLZ4(bytes: Uint8Array, length: number): Uint8Array {
  const data = view(bytes);
  check(bytes.length >= 11 && data.getUint32(0, true) === magic, 'LZ4 frame magic');
  const flags = bytes[4]!, descriptor = bytes[5]!;
  const blockCode = descriptor >>> 4;
  check((flags & 0xc3) === 0x40 && !(descriptor & 0x8f) && blockCode >= 4, 'unsupported LZ4 descriptor');
  const maxBlock = 1 << (8 + 2 * blockCode);
  let index = 6;
  if (flags & 8) {
    check(data.getBigUint64(index, true) === BigInt(length), 'LZ4 content size');
    index += 8;
  }
  check(bytes[index] === ((checksum(bytes.subarray(4, index)) >>> 8) & 255), 'LZ4 header checksum');
  index++;
  const result = new Uint8Array(length);
  let pos = 0;
  while (true) {
    const header = data.getUint32(index, true);
    index += 4;
    if (!header) break;
    const size = header & 0x7fffffff;
    check(size <= maxBlock && index + size <= data.byteLength, 'LZ4 block length');
    const block = bytes.subarray(index, index + size);
    index += size;
    if (flags & 16) {
      check(checksum(block) === data.getUint32(index, true), 'LZ4 block checksum');
      index += 4;
    }
    if (header >>> 31) {
      check(pos + size <= length, 'LZ4 raw block bounds');
      result.set(block, pos);
      pos += size;
    } else {
      pos = decodeBlock(block, result, pos, flags & 32 ? pos : 0, Math.min(length, pos + maxBlock));
    }
  }
  check(pos === length, 'LZ4 output length');
  if (flags & 4) {
    check(checksum(result) === data.getUint32(index, true), 'LZ4 content checksum');
    index += 4;
  }
  check(index === bytes.length, 'trailing LZ4 data');
  return result;
}

function encodeBlock(bytes: Uint8Array, positions: Int32Array, output: Uint8Array): number {
  positions.fill(-1);
  const data = view(bytes);
  let start = 0, pos = 0, cursor = 0;
  function extra(n: number) {
    if (n < 15) return;
    n -= 15;
    while (n >= 255) {
      output[cursor++] = 255;
      n -= 255;
    }
    output[cursor++] = n;
  }
  function literals(match: number) {
    const count = pos - start;
    output[cursor++] = (Math.min(15, count) << 4) | Math.min(15, match);
    extra(count);
    copyLiterals(bytes, start, output, cursor, count);
    cursor += count;
  }
  // A conforming block leaves at least five literals after the last match.
  while (pos + 12 <= bytes.length) {
    const word = data.getUint32(pos, true);
    const slot = Math.imul(word, 0x9e3779b1) >>> 20;
    const previous = positions[slot]!;
    positions[slot] = pos;
    if (previous < 0 || data.getUint32(previous, true) !== word) {
      pos++;
      continue;
    }
    let length = 4;
    while (pos + length + 4 <= bytes.length - 5 &&
      data.getUint32(previous + length, true) === data.getUint32(pos + length, true)) length += 4;
    while (pos + length < bytes.length - 5 && bytes[previous + length] === bytes[pos + length]) ++length;
    literals(length - 4);
    const distance = pos - previous;
    output[cursor++] = distance & 255;
    output[cursor++] = distance >>> 8;
    extra(length - 4);
    pos += length;
    start = pos;
  }
  pos = bytes.length;
  literals(0);
  return cursor;
}

export function encodeLZ4(bytes: Uint8Array): Uint8Array {
  const output = new Uint8Array(11 + bytes.length + Math.ceil(bytes.length / blockSize) * 4);
  const data = view(output);
  data.setUint32(0, magic, true);
  output[4] = 0x60; // independent blocks
  output[5] = 0x40; // 64 KiB
  output[6] = (checksum(output.subarray(4, 6)) >>> 8) & 255;
  const positions = new Int32Array(4096);
  const capacity = Math.min(bytes.length, blockSize);
  const scratch = new Uint8Array(capacity + Math.ceil(capacity / 255) + 16);
  let pos = 7;
  for (let i = 0; i < bytes.length; i += blockSize) {
    const block = bytes.subarray(i, i + blockSize);
    const n = encodeBlock(block, positions, scratch);
    const raw = n >= block.length;
    const payload = raw ? block : scratch.subarray(0, n);
    data.setUint32(pos, payload.length | (raw ? 0x80000000 : 0), true);
    output.set(payload, pos + 4);
    pos += 4 + payload.length;
  }
  return output.subarray(0, pos + 4);
}
