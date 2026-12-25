import { bit } from './bitmap.js';
import { DictionaryVector, indexData } from './dictionary.js';
import type { Schema } from './schema.js';
import type { RecordBatch } from './table.js';
import { makeVector, type Vector, vectorFromArray } from './vector.js';

// One monotonically growing code space per field works for both streams and files.
// Resolve only referenced entries, so a slice never publishes the other rows' strings.
class DictionaryWriter {
  readonly indexType = 'int32';
  private readonly lookup = new Map<string, number>();
  private emitted = false;

  encode(column: Vector) {
    const added: string[] = [];
    const delta = this.emitted;
    this.emitted = true;
    const finish = (indices: Vector) => ({
      indices, delta, values: added.length || !delta ? vectorFromArray(added, 'utf8') : undefined,
    });
    const intern = (value: string | null) => {
      if (value === null) return -1;
      let code = this.lookup.get(value);
      if (code === undefined) {
        code = this.lookup.size;
        if (code > 0x7fffffff) throw new RangeError('Dictionary exceeds int32 range');
        this.lookup.set(value, code);
        added.push(value);
      }
      return code;
    };
    const dict = column instanceof DictionaryVector ? column : undefined;
    const source = dict && indexData(dict.indices);
    const mask = dict?.indices.nullCount ? dict.indices.buffers[0] : undefined;
    // Iceberg commonly supplies 32-bit codes with the same small dictionary
    // in consecutive batches. Prove coverage before forwarding those buffers.
    if (dict && source && (source instanceof Int32Array || source instanceof Uint32Array)
        && !dict.dictionary.nullCount && dict.dictionary.length <= 4096) {
      const seen = new Uint8Array(dict.dictionary.length);
      let remaining = seen.length;
      for (let i = 0; remaining && i < source.length; i++) {
        const key = source[i]!;
        if (!seen[key] && (!mask || bit(mask, dict.indices.offset + i))) {
          seen[key] = 1;
          remaining--;
        }
      }
      if (!remaining) {
        const mapping = new Int32Array(seen.length);
        let identity = true;
        for (let i = 0; i < mapping.length; i++) {
          mapping[i] = intern(dict.dictionary.get(i) as string);
          if (mapping[i] !== i) identity = false;
        }
        if (identity) return finish(dict.indices);
        const codes = new Int32Array(column.length);
        for (let i = 0; i < codes.length; ++i) codes[i] = mapping[source[i]!]!;
        return finish(makeVector('int32', {
          length: codes.length, nullCount: column.nullCount, children: [],
          buffers: [dict.indices.compact().buffers[0]!, new Uint8Array(codes.buffer)],
        }));
      }
    }
    const codes = new Int32Array(column.length);
    const validity = column.nullCount ? new Uint8Array(Math.ceil(column.length / 8)) : undefined;
    // Zero is unseen, -1 is null, positive entries are one-based output codes.
    const remap = dict && new Int32Array(dict.dictionary.length);
    for (let i = 0; i < column.length; i++) {
      let code: number;
      if (dict && source && remap) {
        if (mask && !bit(mask, dict.indices.offset + i)) continue;
        const key = Number(source[i]);
        let mapped = remap[key]!;
        if (mapped === 0) {
          const value = intern(dict.dictionary.get(key) as string | null);
          remap[key] = mapped = value < 0 ? -1 : value + 1;
        }
        code = mapped - 1;
      } else code = intern(column.get(i) as string | null);
      if (code < 0) continue;
      if (validity) validity[i >>> 3]! |= 1 << (i & 7);
      codes[i] = code;
    }
    return finish(makeVector('int32', {
      length: codes.length, nullCount: column.nullCount, children: [],
      buffers: [validity ?? new Uint8Array(), new Uint8Array(codes.buffer)],
    }));
  }
}

// A table assembled from slices can share one dictionary. Preserve its physical
// integer type only if every dictionary value belongs to the selected rows.
function sharedDictionary(batches: readonly RecordBatch[], i: number) {
  const first = batches[0]!.columns[i];
  if (!(first instanceof DictionaryVector)) return;
  const values = first.dictionary;
  const indexType = first.indices.type;
  if (typeof indexType !== 'string' || !/^u?int(8|16|32|64)$/.test(indexType)) return;
  if (values.length > batches.reduce((n, b) => n + b.numRows, 0)) return;
  const seen = new Uint8Array(values.length);
  let remaining = values.length;
  for (const batch of batches) {
    const column = batch.columns[i];
    if (!(column instanceof DictionaryVector) || column.dictionary !== values || column.indices.type !== indexType) return;
    const indices = column.indices;
    const codes = indexData(indices);
    for (let j = 0; remaining && j < codes.length; j++) {
      const k = Number(codes[j]);
      if (!seen[k] && indices.isValid(j)) {
        seen[k] = 1;
        remaining--;
      }
    }
  }
  if (remaining) return;
  let emitted = false;
  return {
    indexType,
    encode(column: Vector) {
      if (!(column instanceof DictionaryVector)) throw new TypeError('Expected dictionary vector');
      const dictionary = emitted ? undefined : values;
      emitted = true;
      return { indices: column.indices, values: dictionary, delta: false };
    },
  };
}

export function dictionaryWriters(schema: Schema, names?: readonly string[], batches?: readonly RecordBatch[]) {
  const writers = new Map<number, DictionaryWriter | NonNullable<ReturnType<typeof sharedDictionary>>>();
  if (names) {
    for (const name of names) {
      const i = schema.fields.findIndex(f => f.name === name);
      if (schema.fields[i]?.type !== 'utf8') throw new TypeError('Expected UTF-8 dictionary column: ' + name);
      writers.set(i, new DictionaryWriter());
    }
  } else if (batches?.length) {
    schema.fields.forEach((f, i) => {
      const shared = sharedDictionary(batches, i);
      if (shared) writers.set(i, shared);
      else if (f.type === 'utf8' && batches.every(b => b.columns[i] instanceof DictionaryVector)) {
        writers.set(i, new DictionaryWriter());
      }
    });
  }
  return writers;
}
