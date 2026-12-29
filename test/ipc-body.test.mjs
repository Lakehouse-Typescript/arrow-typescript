import assert from 'node:assert/strict';
import test from 'node:test';
import { tableFromArrays, tableFromIPC, tableToIPC } from '../dist/index.js';

for (const format of ['stream', 'file']) {
  test(`IPC ${format} produces an owned Fetch body for a shared input buffer`, async () => {
    const input = new Int32Array(new SharedArrayBuffer(8));
    input.set([10, 20]);
    const bytes = tableToIPC(tableFromArrays({ id: input }), format);
    assert.ok(bytes.buffer instanceof ArrayBuffer);
    assert.equal(bytes.byteOffset, 0);
    assert.equal(bytes.byteLength, bytes.buffer.byteLength);
    input.fill(0);
    const response = new Response(bytes);
    assert.deepEqual(tableFromIPC(new Uint8Array(await response.arrayBuffer())).toArray(), [{ id: 10 }, { id: 20 }]);
  });
}
