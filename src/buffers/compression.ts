import { check, size, view } from '../ipc-metadata.js';
import { decodeLZ4, encodeLZ4 } from './lz4.js';
import { checkReadLimit, type Compression, type IPCReadOptions, type IPCWriteOptions } from '../ipc-options.js';

interface Zlib {
  zstdCompressSync(data: Uint8Array): Uint8Array;
  zstdDecompressSync(data: Uint8Array, options: { maxOutputLength: number }): Uint8Array;
}

// Resolve the optional platform codec only when processing Zstandard data.
function zlib(): Zlib {
  const runtime = globalThis as { process?: { getBuiltinModule?: (name: 'node:zlib') => Zlib } };
  const module = runtime.process?.getBuiltinModule?.('node:zlib');
  if (!module?.zstdDecompressSync) throw new Error('Supply a zstd codec for Zstandard IPC or use Node.js with Zstandard support');
  return module;
}

export function compress(bytes: Uint8Array, codec: Compression, zstd?: IPCWriteOptions['zstd']) {
  if (!bytes.length) return bytes;
  const encoded = bytes.length < 16 ? bytes : codec === 'lz4' ? encodeLZ4(bytes) :
    zstd === undefined ? zlib().zstdCompressSync(bytes) : zstd.compress(bytes);
  if (!(encoded instanceof Uint8Array) || !encoded.length) throw new TypeError('Expected compressed IPC bytes');
  const payload = encoded.length < bytes.length ? encoded : bytes;
  const result = new Uint8Array(8 + payload.length);
  view(result).setBigInt64(0, payload === bytes ? -1n : BigInt(bytes.length), true);
  result.set(payload, 8);
  return result;
}

export function decompress(
  bytes: Uint8Array, codec: Compression, decodedBytes: number, maxDecodedBytes: number, zstd?: IPCReadOptions['zstd'],
) {
  if (!bytes.length) return bytes;
  check(bytes.length >= 8, 'compressed buffer prefix');
  const declared = view(bytes).getBigInt64(0, true);
  const payload = bytes.subarray(8);
  if (declared === -1n) return payload;
  const length = size(declared);
  checkReadLimit('maxDecodedBytes', decodedBytes + length, maxDecodedBytes);
  if (codec === 'lz4') return decodeLZ4(payload, length);
  const result = zstd === undefined
    ? zlib().zstdDecompressSync(payload, { maxOutputLength: Math.max(1, length) })
    : zstd.decompress(payload, length);
  if (!(result instanceof Uint8Array)) throw new TypeError('Expected decompressed IPC bytes');
  check(result.length === length, 'Zstandard output length');
  // A WebAssembly decoder can reuse its output memory on the next call.
  if (zstd !== undefined) return new Uint8Array(result);
  return new Uint8Array(result.buffer, result.byteOffset, result.length);
}
