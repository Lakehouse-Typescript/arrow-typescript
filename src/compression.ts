import { check, size, view } from './ipc-metadata.js';
import { decodeLZ4, encodeLZ4 } from './lz4.js';
import type { Compression } from './ipc-options.js';

interface Zlib {
  zstdCompressSync(data: Uint8Array): Uint8Array;
  zstdDecompressSync(data: Uint8Array, options: { maxOutputLength: number }): Uint8Array;
}

// Resolve the optional platform codec only when processing Zstandard data.
function zlib(): Zlib {
  const runtime = globalThis as { process?: { getBuiltinModule?: (name: 'node:zlib') => Zlib } };
  const module = runtime.process?.getBuiltinModule?.('node:zlib');
  if (!module?.zstdDecompressSync) throw new Error('Zstandard IPC requires the Node.js Zstandard codec');
  return module;
}

export function compress(bytes: Uint8Array, codec: Compression) {
  if (!bytes.length) return bytes;
  const encoded = bytes.length < 16 ? bytes : codec === 'lz4' ? encodeLZ4(bytes) : zlib().zstdCompressSync(bytes);
  const payload = encoded.length < bytes.length ? encoded : bytes;
  const result = new Uint8Array(8 + payload.length);
  view(result).setBigInt64(0, payload === bytes ? -1n : BigInt(bytes.length), true);
  result.set(payload, 8);
  return result;
}

export function decompress(bytes: Uint8Array, codec: Compression, remaining: number) {
  if (!bytes.length) return bytes;
  check(bytes.length >= 8, 'compressed buffer prefix');
  const declared = view(bytes).getBigInt64(0, true);
  const payload = bytes.subarray(8);
  if (declared === -1n) return payload;
  const length = size(declared);
  check(length <= remaining, 'decoded buffer limit');
  if (codec === 'lz4') return decodeLZ4(payload, length);
  const result = zlib().zstdDecompressSync(payload, { maxOutputLength: Math.max(1, length) });
  check(result.length === length, 'Zstandard output length');
  return new Uint8Array(result.buffer, result.byteOffset, result.length);
}
