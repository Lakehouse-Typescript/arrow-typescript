import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createIPCMessageReader, createIPCMessageWriter, defaultIPCReadLimits, IPCReadLimitError, isIPCReadLimitError,
  openIPCFile, openIPCFileAsync, readIPCStream, recordBatchFromArrays, tableFromArrays, tableFromIPC, tableToIPC,
} from 'arrow-typescript';

test('IPC readers capture inclusive budgets and report option keys', () => {
  assert.ok(Object.isFrozen(defaultIPCReadLimits));
  const batch = recordBatchFromArrays({ id: Int32Array.of(42) });
  const writer = createIPCMessageWriter(batch.schema);
  const { header, body } = writer.schema;
  const [data] = writer.write(batch);
  const options = { maxMetadataBytes: header.length, maxBodyBytes: data.body.length };
  const reader = createIPCMessageReader(options);
  options.maxMetadataBytes = 0;
  assert.equal(reader.read(header, body), undefined);
  assert.throws(() => createIPCMessageReader(options).read(header, body), error => {
    assert.ok(error instanceof RangeError && error instanceof IPCReadLimitError);
    assert.ok(isIPCReadLimitError(error));
    assert.ok(isIPCReadLimitError(error, 'maxBodyBytes', 'maxMetadataBytes'));
    assert.equal(isIPCReadLimitError(error, 'maxBodyBytes'), false);
    assert.equal(error.resource, 'maxMetadataBytes');
    assert.equal(error.limitName, 'maxMetadataBytes');
    assert.equal(error.actual, header.length);
    assert.equal(error.limit, 0);
    assert.equal(error.unit, 'bytes');
    return true;
  });
  assert.throws(() => createIPCMessageReader({ maxBodyBytes: data.body.length - 1 }).read(data.header, data.body), {
    name: 'IPCReadLimitError', resource: 'maxBodyBytes', actual: data.body.length, limit: data.body.length - 1,
  });
  const exact = createIPCMessageReader({ maxBodyBytes: data.body.length });
  exact.read(header, body);
  assert.deepEqual(exact.read(data.header, data.body).toArray(), batch.toArray());
});

test('invalid configurations and malformed input are distinct from exhausted budgets', async () => {
  const unused = { size: 1024, readAt: assert.fail };
  for (const maxDecodedBytes of [-1, 0.1, null, NaN, Infinity, 2 ** 53]) {
    await assert.rejects(openIPCFileAsync(unused, { maxDecodedBytes }), error =>
      error instanceof RangeError && /maxDecodedBytes/.test(error.message) && !isIPCReadLimitError(error));
  }
  assert.throws(() => openIPCFile(new Uint8Array()), error =>
    error instanceof RangeError && !isIPCReadLimitError(error));
});

test('file footers and stream headers share the metadata budget', async () => {
  const table = tableFromArrays({ id: Int32Array.of(42) });
  const file = tableToIPC(table, 'file');
  const footer = new DataView(file.buffer, file.byteOffset).getInt32(file.length - 10, true);
  const error = { name: 'IPCReadLimitError', resource: 'maxMetadataBytes', actual: footer, limit: footer - 1 };
  assert.throws(() => openIPCFile(file, { maxMetadataBytes: footer - 1 }), error);
  await assert.rejects(openIPCFileAsync(file, { maxMetadataBytes: footer - 1 }), error);
  const stream = tableToIPC(table);
  const header = new DataView(stream.buffer, stream.byteOffset).getInt32(4, true);
  await assert.rejects(Array.fromAsync(readIPCStream([stream], { maxMetadataBytes: header - 1 })), {
    name: 'IPCReadLimitError', resource: 'maxMetadataBytes', actual: header, limit: header - 1,
  });
});

test('the decoded limit reports cumulative lengths across raw and compressed buffers', () => {
  const table = tableFromArrays({ x: new Int32Array(64), y: new Int32Array(64) });
  for (const compression of [undefined, 'lz4', 'zstd']) {
    const bytes = tableToIPC(table, 'stream', { compression });
    assert.throws(() => tableFromIPC(bytes, { maxDecodedBytes: 511 }), {
      name: 'IPCReadLimitError', resource: 'maxDecodedBytes', actual: 512, limit: 511, unit: 'bytes',
    });
    assert.equal(tableFromIPC(bytes, { maxDecodedBytes: 512 }).numRows, 64);
  }
});

test('schema field budget is shared by top-level and nested fields', async () => {
  const { decodeMessage, decodeSchema } = await import('../dist/ipc-metadata.js');
  const batch = recordBatchFromArrays({ left: [[1]], right: [[2]] });
  const { header } = decodeMessage(createIPCMessageWriter(batch.schema).schema.header);
  // Keep the real field tables and vary only the byte budget used by the decoder.
  const limited = bytes => decodeSchema({
    data: { byteLength: bytes }, short: header.short.bind(header),
    tables: header.tables.bind(header), metadata: header.metadata.bind(header),
  });
  assert.deepEqual(limited(16).schema, batch.schema);
  assert.throws(() => limited(12), /schema field count/);
});
