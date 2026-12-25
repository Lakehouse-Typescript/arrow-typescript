import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DictionaryVector, dictionaryFromArray, field, readIPCStream, schema, tableFromArrays, tableFromIPC,
  tableToIPC, vectorFromArray, writeIPCStream,
} from 'arrow-typescript';

const batch = values => tableFromArrays({ city: dictionaryFromArray(values), label: dictionaryFromArray(values.toReversed()) });
const input = batch([null, null]).concat(batch(['b', 'a', null]), batch(['a', 'b', '猫']), batch(['b']));
for (const format of ['file', 'stream']) {
  test(format + ' keeps independent dictionaries, empty bases, deltas and nulls', () => {
    for (const compression of [undefined, 'lz4', 'zstd']) {
      const bytes = tableToIPC(input, format, { compression });
      const output = tableFromIPC(bytes);
      assert.deepEqual(output.toArray(), input.toArray());
      for (const b of output.batches) for (const v of b.columns) assert.ok(v instanceof DictionaryVector);
      if (format === 'stream') {
        assert.deepEqual(output.batches.map(b => b.columns[0].dictionary.length), [0, 2, 3, 3]);
      }
      const plain = tableFromIPC(tableToIPC(input, format, { dictionaryColumns: [] }));
      assert.deepEqual(plain.toArray(), input.toArray());
      assert.ok(!(plain.batches[0].columns[0] instanceof DictionaryVector));
    }
  });
  test(format + ' limits the wire dictionary to referenced values and translates null entries', () => {
    const values = vectorFromArray(['excluded', 'x', null, 'x', 'y']);
    const column = new DictionaryVector(vectorFromArray([0n, 1n, 2n, 3n, 4n, null, 0n], 'int64'), values);
    const bytes = tableToIPC(tableFromArrays({ column }).slice(1, -1), format);
    assert.equal(Buffer.from(bytes).includes('excluded'), false);
    const restored = tableFromIPC(bytes).getChild('column');
    assert.deepEqual(restored.dictionary.toArray(), ['x', 'y']);
    assert.deepEqual(restored.toArray(), ['x', null, 'x', 'y', null]);
  });
}

test('streaming dictionaries accept plain inputs and emit the schema before pulling batches', async () => {
  const s = schema([field('a', 'utf8')]);
  let pulled = 0;
  async function* source() {
    for (const a of [[], [null], ['a', 'a'], ['b', 'a']]) {
      pulled++;
      yield tableFromArrays({ a }, s).batches[0];
    }
  }
  const stream = writeIPCStream(s, source(), { dictionaryColumns: ['a'] });
  const header = await stream.next();
  assert.equal(pulled, 0);
  const batches = await Array.fromAsync(readIPCStream([header.value, ...await Array.fromAsync(stream)]));
  assert.deepEqual(batches.map(b => b.columns[0].toArray()), [[], [null], ['a', 'a'], ['b', 'a']]);
  assert.ok(batches.every(b => b.columns[0] instanceof DictionaryVector));
  for (const col of ['n', 'missing']) {
    assert.throws(() => tableToIPC(tableFromArrays({ n: [42] }), 'stream', { dictionaryColumns: [col] }), /UTF-8/);
  }
});

test('32-bit dictionary forwarding checks coverage, duplicates and nonzero validity offsets', () => {
  const build = (codes, values) => tableFromArrays({
    city: new DictionaryVector(vectorFromArray(codes, 'uint32'), vectorFromArray(values)),
  });
  const first = build([0, 1, null, 2, 3, 0], ['hidden', 'a', 'a', 'b']).slice(1, -1);
  const second = build([1, 0, null, 1, 0], ['b', 'a']).slice(1);
  const bytes = tableToIPC(first.concat(second));
  assert.equal(Buffer.from(bytes).includes('hidden'), false);
  assert.deepEqual(tableFromIPC(bytes).getChild('city').toArray(), ['a', null, 'a', 'b', 'b', null, 'a', 'b']);
});

test('long delta sequences keep old snapshots and preserve code order through compaction', () => {
  const parts = Array.from({ length: 257 }, (_, i) => batch(['first', 'value' + i, null]));
  const input = parts[0].concat(...parts.slice(1));
  const bytes = tableToIPC(input);
  const output = tableFromIPC(bytes);
  assert.deepEqual(output.toArray(), input.toArray());
  for (const i of [0, 1, 2, 127, 128, 256]) {
    const dict = output.batches[i].columns[0].dictionary;
    assert.equal(dict.length, i + 2);
    assert.equal(dict.get(i + 1), 'value' + i);
    assert.deepEqual(dict.compact().toArray(), ['first', ...Array.from({ length: i + 1 }, (_, j) => 'value' + j)]);
  }
});
