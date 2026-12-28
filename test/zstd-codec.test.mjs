import assert from 'node:assert/strict';
import test from 'node:test';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import {
  createIPCMessageReader, createIPCMessageWriter, openIPCFile, openIPCFileAsync,
  readIPCStream, tableFromArrays, tableFromIPC, tableToIPC, writeIPCStream,
} from 'arrow-typescript';

const table = tableFromArrays({
  id: new Int32Array(1024).fill(22),
  rank: new Int32Array(1024).fill(33),
  city: Array.from({ length: 1024 }, (_, i) => 'city-' + (i % 32)),
});
const [batch] = table.batches;

function codec() {
  // Some WebAssembly codecs return a view of the same scratch buffer on every call.
  const scratch = new Uint8Array(16384);
  return {
    writes: 0, reads: 0,
    compress(bytes) {
      this.writes++;
      return zstdCompressSync(bytes);
    },
    decompress(bytes, size) {
      this.reads++;
      const result = zstdDecompressSync(bytes, { maxOutputLength: size });
      assert.equal(result.length, size);
      scratch.set(result);
      return scratch.subarray(0, size);
    },
  };
}

test('custom Zstandard works with files, selected range reads, streams and transport messages', async t => {
  const native = tableToIPC(table, 'file', { compression: 'zstd' });
  const zstd = codec();
  const write = { compression: 'zstd', zstd, dictionaryColumns: ['city'] };
  const builtin = process.getBuiltinModule;
  t.mock.method(process, 'getBuiltinModule', name => name === 'node:zlib' ? undefined : builtin(name));
  assert.throws(() => tableFromIPC(native), /zstd codec/);
  assert.deepEqual(tableFromIPC(native, { zstd }).toArray(), table.toArray());
  const file = tableToIPC(table, 'file', write);
  assert.ok(zstd.writes >= 4);
  assert.deepEqual(openIPCFile(file, { zstd }).readBatch(0).toArray(), batch.toArray());
  const reads = zstd.reads;
  const opened = await openIPCFileAsync(file, { zstd, columns: ['rank'] });
  assert.equal(zstd.reads, reads);
  assert.equal((await opened.readBatch(0)).get(0).rank, 33);
  assert.equal(zstd.reads, reads + 1);
  const chunks = await Array.fromAsync(writeIPCStream(table.schema, [batch], write));
  const streamed = await Array.fromAsync(readIPCStream(chunks, { zstd }));
  assert.deepEqual(streamed[0].toArray(), batch.toArray());
  const writer = createIPCMessageWriter(table.schema, write);
  const reader = createIPCMessageReader({ zstd });
  const messages = [writer.schema, ...writer.write(batch)];
  const result = messages.map(({ header, body }) => reader.read(header, body));
  assert.deepEqual(result.at(-1).toArray(), batch.toArray());
  assert.throws(() => tableFromIPC(file), /zstd codec/);
  t.mock.restoreAll();
  assert.deepEqual(tableFromIPC(file).toArray(), table.toArray());
});

test('limit checks run before the codec and projected reads skip unused buffers', () => {
  const zstd = codec();
  const bytes = tableToIPC(table, 'stream', { compression: 'zstd' });
  assert.throws(() => tableFromIPC(bytes, { zstd, maxDecodedBytes: 1024 }), /decoded buffer limit/);
  assert.equal(zstd.reads, 0);
  assert.equal(tableFromIPC(bytes, { zstd, columns: [] }).numRows, table.numRows);
  assert.equal(zstd.reads, 0);
  for (const compression of [undefined, 'lz4']) {
    const encoded = tableToIPC(table, 'stream', { compression, zstd });
    assert.deepEqual(tableFromIPC(encoded, { zstd }).get(0), table.get(0));
  }
  assert.deepEqual([zstd.writes, zstd.reads], [0, 0]);
});

test('Zstandard codecs return synchronous byte views of the expected size', () => {
  const bytes = tableToIPC(table, 'file', { compression: 'zstd' });
  for (const bad of [null, new Uint16Array(1), Promise.resolve(new Uint8Array(1))]) {
    assert.throws(() => tableFromIPC(bytes, { zstd: { decompress: () => bad } }), TypeError);
    assert.throws(() => tableToIPC(table, 'file', { compression: 'zstd', zstd: { compress: () => bad } }), TypeError);
  }
  assert.throws(() => tableToIPC(table, 'file', {
    compression: 'zstd', zstd: { compress: () => new Uint8Array() },
  }), TypeError);
  for (const delta of [-1, 1]) {
    const zstd = { decompress: (_, length) => new Uint8Array(length + delta) };
    assert.throws(() => tableFromIPC(bytes, { zstd }), /Zstandard output length/);
  }
});
