import assert from 'node:assert/strict';
import test from 'node:test';
import {
  openIPCStream, readIPCStream, tableFromArrays, tableToIPC, writeIPCStream,
} from 'arrow-typescript';

const first = tableFromArrays({ id: [9007199254740993n, 7n], blob: ['x'.repeat(8000), 'b'], city: ['Oslo', 'Paris'] });
const table = first.concat(first);
const bytes = tableToIPC(table);
const chunks = await Array.fromAsync(writeIPCStream(table.schema, table.batches));
const strict = { requireEndMarker: true };

test('schema projection precedes the first batch and close releases a paused source once', async () => {
  let closed = 0;
  async function* source() {
    try {
      yield chunks[0];
      assert.fail('read ahead');
    } finally {
      closed++;
    }
  }
  const stream = await openIPCStream(source(), { columns: ['city', 'id'] });
  assert.deepEqual(stream.schema.fields.map(f => f.name), ['city', 'id']);
  await Promise.all([stream.close(), stream[Symbol.asyncDispose]()]);
  assert.equal(closed, 1);
  assert.equal((await stream.batches.next()).done, true);
});

test('schema-only streams and zero-column projections keep their shape', async () => {
  const empty = await openIPCStream(writeIPCStream(table.schema, []), strict);
  assert.deepEqual(empty.schema, table.schema);
  assert.deepEqual(await Array.fromAsync(empty.batches), []);
  const counts = await openIPCStream([bytes], { columns: [], ...strict });
  assert.deepEqual(counts.schema.fields, []);
  assert.deepEqual((await Array.fromAsync(counts.batches)).map(b => b.numRows), [2, 2]);
});

test('a finite stream verifies physical EOF as well as optional explicit framing', async () => {
  const clean = bytes.subarray(0, -8);
  const read = async (source, options) => Array.fromAsync((await openIPCStream(source, options)).batches);
  assert.equal((await read([clean])).length, 2);
  await assert.rejects(read([clean], strict), /end marker/);
  assert.equal((await read([clean, new Uint8Array(4), new Uint8Array()], strict)).length, 2);
  for (const source of [[Buffer.concat([bytes, bytes])], [bytes, new Uint8Array(), bytes]]) {
    await assert.rejects(read(source), /trailing bytes/);
  }
  async function* failure() {
    yield bytes;
    throw new Error('transport failed after EOS');
  }
  await assert.rejects(read(failure()), /transport failed/);
  assert.equal((await Array.fromAsync(readIPCStream(failure()))).length, 2);
  await assert.rejects(read([bytes.slice(0, -9)]), /truncated/);
  await assert.rejects(read([chunks[0], chunks[0]]), /unexpected schema/);
  await assert.rejects(read([]), /missing schema/);
  await assert.rejects(read([bytes], { maxBodyBytes: 1 }), /body limit/);
  await assert.rejects(read([bytes], { requireEndMarker: 'yes' }), TypeError);
});

test('live reads enforce requested framing and stop at the first marker', async () => {
  const clean = bytes.subarray(0, -8);
  assert.equal((await Array.fromAsync(readIPCStream([clean]))).length, 2);
  await assert.rejects(Array.fromAsync(readIPCStream([clean], strict)), /end marker/);
  const unused = { [Symbol.asyncIterator]: assert.fail };
  await assert.rejects(readIPCStream(unused, { requireEndMarker: 'yes' }).next(), TypeError);
  const reason = new Error('cancelled before opening');
  await assert.rejects(readIPCStream(unused, { signal: AbortSignal.abort(reason) }).next(), error => error === reason);
  let closed = 0;
  async function* live() {
    try {
      yield bytes;
      assert.fail('pulled past the live end marker');
    } finally {
      closed++;
    }
  }
  assert.equal((await Array.fromAsync(readIPCStream(live(), strict))).length, 2);
  assert.equal(closed, 1);
});

test('abort interrupts a live pull and releases the input once', { timeout: 3000 }, async () => {
  const controller = new AbortController();
  const stalled = Promise.withResolvers();
  let closed = 0;
  const source = {
    [Symbol.asyncIterator]() { return this; },
    next() {
      stalled.resolve();
      return new Promise(() => {});
    },
    async return() { closed++; return { done: true }; },
  };
  const batches = readIPCStream(source, { signal: controller.signal });
  const first = batches.next();
  await stalled.promise;
  const reason = new Error('stopped live pull');
  controller.abort(reason);
  await assert.rejects(first, error => error === reason);
  await batches.return();
  assert.equal(closed, 1);
});

test('retained batches own selected data when a transport refills its buffer', async () => {
  for (const compression of [undefined, 'lz4']) {
    const data = tableToIPC(table, 'stream', { dictionaryColumns: ['city'], compression });
    for (const width of [47, 512, data.length]) {
      function* source() {
        const scratch = Buffer.alloc(width + 7).subarray(7);
        for (let i = 0; i < data.length; i += width) {
          const part = data.subarray(i, i + width);
          scratch.set(part);
          yield scratch.subarray(0, part.length);
          scratch.fill(0);
        }
      }
      for (const columns of [undefined, ['city', 'id']]) {
        const stream = await openIPCStream(source(), { columns, ...strict });
        const all = await Array.fromAsync(stream.batches);
        assert.deepEqual(all.flatMap(b => b.getChild('city').toArray()), ['Oslo', 'Paris', 'Oslo', 'Paris']);
        assert.deepEqual(all.flatMap(b => b.getChild('id').toArray()), [9007199254740993n, 7n, 9007199254740993n, 7n]);
      }
    }
  }
});

test('abort interrupts stalled opening and close interrupts an in-flight read', { timeout: 1500 }, async () => {
  for (const opening of [true, false]) {
    const controller = new AbortController();
    const stalled = Promise.withResolvers();
    let closed = 0;
    let header = !opening;
    const source = {
      [Symbol.asyncIterator]() { return this; },
      next() {
        if (header) {
          header = false;
          return Promise.resolve({ value: chunks[0], done: false });
        }
        stalled.resolve();
        return new Promise(() => {});
      },
      async return() { closed++; return { done: true }; },
    };
    const start = openIPCStream(source, { signal: controller.signal });
    const stream = opening ? undefined : await start;
    const read = opening ? start : stream.batches.next();
    await stalled.promise;
    const rejected = assert.rejects(read, { name: 'AbortError' });
    if (opening) controller.abort();
    else await stream.close();
    await rejected;
    assert.equal(closed, 1);
  }
});

test('pre-abort, abort between batches and consumer break release resources', async () => {
  await assert.rejects(openIPCStream({
    [Symbol.iterator]() { assert.fail('opened before checking signal'); },
  }, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  for (const abort of [true, false]) {
    const controller = new AbortController();
    let closed = false;
    function* source() {
      try { yield bytes; } finally { closed = true; }
    }
    const stream = await openIPCStream(source(), { signal: controller.signal });
    if (abort) {
      await stream.batches.next();
      controller.abort(new Error('stopped'));
      await assert.rejects(stream.batches.next(), /stopped/);
    } else {
      for await (const batch of stream.batches) {
        assert.equal(batch.numRows, 2);
        break;
      }
    }
    assert.equal(closed, true);
    await stream.close();
  }
});

test('close waits for asynchronous cleanup and preserves the first failure', async () => {
  const release = Promise.withResolvers();
  let cleaned = false;
  async function* source() {
    try { yield bytes; }
    finally {
      await release.promise;
      cleaned = true;
    }
  }
  const stream = await openIPCStream(source());
  const closing = stream.close().then(() => assert.equal(cleaned, true));
  await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  await closing;
  async function* broken(data) {
    try { yield data; }
    finally { throw new Error('cleanup failed'); }
  }
  const paused = await openIPCStream(broken(bytes));
  await assert.rejects(paused.close(), /cleanup failed/);
  const invalid = await openIPCStream(broken(Buffer.concat([chunks[0], Buffer.alloc(4, 0x7f)])));
  await assert.rejects(invalid.batches.next(), /metadata limit/);
});

test('live streams keep metadata, dictionaries and projected data stable across buffer refills', async () => {
  const part = i => tableFromArrays({
    id: Int32Array.of(i, 2 * i, 3 * i), city: ['city-' + i, 'city-1', null], other: ['text' + i, 'same', null],
  });
  const expected = part(1).concat(part(2), part(3));
  for (const compression of [undefined, 'lz4']) {
    const data = tableToIPC(expected, 'stream', { dictionaryColumns: ['city'], compression });
    for (const width of [16, 64, 256, data.length]) {
      function* refill() {
        const scratch = Buffer.alloc(width + 5).subarray(5);
        for (let i = 0; i < data.length; i += width) {
          const next = data.subarray(i, i + width);
          scratch.set(next);
          yield scratch.subarray(0, next.length);
          scratch.fill(0);
        }
      }
      const custom = [];
      custom[Symbol.iterator] = refill;
      for (const columns of [undefined, ['id'], ['city', 'id']]) {
        const rows = (columns ? expected.select(columns) : expected).toArray();
        for (const input of [refill(), custom, (async function* () { yield* refill(); })()]) {
          const batches = [], immediate = [];
          for await (const batch of readIPCStream(input, { columns })) {
            immediate.push(...batch.toArray());
            batches.push(batch);
          }
          assert.deepEqual(immediate, rows);
          assert.deepEqual(batches.flatMap(batch => batch.toArray()), rows);
        }
      }
    }
  }
});

test('a projected live iterator copies selected bytes only and still stops at its end marker', async () => {
  const data = tableToIPC(tableFromArrays({ skip: [new Uint8Array(65536)], id: Int32Array.of(42) }));
  function* input() {
    try {
      yield data;
      assert.fail('live reader pulled past its end marker');
    } finally {
      data.fill(0);
    }
  }
  const [batch] = await Array.fromAsync(readIPCStream(input(), { columns: ['id'], maxDecodedBytes: 4 }));
  assert.equal(batch.get(0).id, 42);
  assert.ok(batch.getChild('id').buffers[1].buffer.byteLength <= 8);
});
