import { aligned } from './buffers/alignment.js';
import { bit } from './buffers/bitmap.js';
import { DeferredVector } from './deferred.js';
import { numericArrays, type DataType, type NumericType, type TypedArray, type ValueOf } from './schema.js';
import { containsUnion, maskedValue } from './union.js';
import { isRow, makeVector, type Vector, vectorFromArray } from './vector.js';

export function indexData(indices: Vector): TypedArray {
  const type = indices.type;
  if (typeof type !== 'string' || !Object.hasOwn(numericArrays, type) || type.startsWith('float')) {
    throw new TypeError('Dictionary indices must be integers');
  }
  const Ctor: new (buffer: ArrayBufferLike, start: number, length: number) => TypedArray = numericArrays[type as NumericType];
  const width = numericArrays[type as NumericType].BYTES_PER_ELEMENT;
  const bytes = aligned(indices.buffers[1]!, width, indices.offset + indices.length);
  const start = bytes.byteOffset + indices.offset * width;
  return new Ctor(bytes.buffer, start, indices.length);
}

// Only code generated here or sliced from a validated vector can skip the
// range check. Keep this marker private to the module.
const checkedCodes = Symbol();

// Validate codes once, without expanding the values or allocating a row array.
// Null slots may contain arbitrary bits, including out-of-range codes.
function validateCodes(codes: TypedArray, indices: Vector, values: Vector) {
  let nulls = indices.nullCount;
  const limit = values.length;
  const nullable = values.nullCount > 0;
  // A single unsigned comparison covers negative and oversized 32-bit codes.
  // For wider dictionaries a negative signed code could wrap into range.
  if (!nullable && limit <= 0x80000000 && (codes instanceof Int32Array || codes instanceof Uint32Array)) {
    for (let i = 0; i < codes.length; i++) {
      if ((codes[i]! >>> 0) >= limit && indices.isValid(i)) {
        throw new RangeError('Invalid Arrow IPC: dictionary index out of bounds');
      }
    }
    return nulls;
  }
  for (let i = 0; i < codes.length; i++) {
    const code = Number(codes[i]);
    if (code < 0 || code >= limit) {
      if (!indices.isValid(i)) continue;
      throw new RangeError('Invalid Arrow IPC: dictionary index out of bounds');
    }
    if (nullable && !values.isValid(code) && indices.isValid(i)) nulls++;
  }
  return nulls;
}

function nullPositions(indices: Vector) {
  const rows = new Uint32Array(indices.nullCount);
  if (!rows.length) { return rows; }
  const valid = indices.buffers[0]!;
  const start = indices.offset, end = start + indices.length;
  let count = 0;
  for (let i = start; i < end;) {
    if (!(i & 7) && valid[i >>> 3] === 255) {
      i += 8;
      continue;
    }
    if (!bit(valid, i)) { rows[count++] = i - start; }
    i++;
  }
  return rows;
}

// get() creates fresh byte views, lists, map entries and structs on each read.
// Compare their logical contents, keeping different union value shapes distinct.
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || a === null) return Number.isNaN(a) && Number.isNaN(b);
  if (a instanceof Uint8Array) {
    if (!(b instanceof Uint8Array) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameValue(a[i], b[i])) return false;
    return true;
  }
  if (!isRow(a) || !isRow(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && sameValue(a[k], b[k]));
}

export class DictionaryVector<T extends DataType = DataType> extends DeferredVector<T> {
  readonly indices: Vector;
  readonly dictionary: Vector<T>;
  private readonly codes: TypedArray;
  private readonly validity: Uint8Array | undefined;
  private readonly strings: (string | undefined)[] | undefined;

  constructor(indices: Vector, dictionary: Vector<T>, checked?: typeof checkedCodes) {
    const codes = indexData(indices);
    super(dictionary.type, indices.length, checked === checkedCodes
      ? indices.nullCount : validateCodes(codes, indices, dictionary));
    this.indices = indices;
    this.codes = codes;
    this.dictionary = dictionary;
    this.validity = indices.nullCount ? indices.buffers[0] : undefined;
    // Cache only immutable strings. Keep high-cardinality dictionaries bounded.
    if ((dictionary.type === 'utf8' || dictionary.type === 'largeUtf8' || dictionary.type === 'utf8View')
        && dictionary.length <= 65536) {
      this.strings = [];
    }
  }

  override isValid(index: number): boolean {
    if (!this.indices.isValid(index)) return false;
    // Run-end encoding stores nulls in the values child, with a zero parent count.
    return this.dictionary.isValid(Number(this.codes[index]));
  }

  override get(index: number): ValueOf<T> | null {
    if (!Number.isInteger(index) || index < 0 || index >= this.length) return null;
    if (this.validity && !bit(this.validity, this.indices.offset + index)) return null;
    const code = Number(this.codes[index]);
    const cached = this.strings?.[code];
    if (cached !== undefined) return cached as ValueOf<T>;
    const value = this.dictionary.get(code);
    if (this.strings && typeof value === 'string') this.strings[code] = value;
    return value;
  }

  override slice(start = 0, end = this.length): DictionaryVector<T> {
    // If the parent references a null entry, recount those references for
    // the slice. Otherwise the sliced index bitmap gives the exact count.
    const checked = this.nullCount === this.indices.nullCount ? checkedCodes : undefined;
    return new DictionaryVector(this.indices.slice(start, end), this.dictionary, checked);
  }

  /** Return matching row positions. Every dictionary entry is compared at most once. */
  indicesOf(value: ValueOf<T> | null): Uint32Array {
    // Scalar nulls come entirely from the indices when no referenced entry
    // is null. Skip whole valid bytes and allocate only the matching rows.
    if (value === null && typeof this.type === 'string' && this.nullCount === this.indices.nullCount) {
      return nullPositions(this.indices);
    }
    // A short slice can reference just a few values in a large shared dictionary.
    // Cache comparisons on demand, leaving unreferenced entries untouched.
    const dense = this.dictionary.length <= this.length * 16 ? new Uint8Array(this.dictionary.length) : undefined;
    const sparse = dense ? undefined : new Map<number, number>();
    let rows: Uint32Array | undefined;
    let count = 0, i = 0, unseen = this.dictionary.length;
    for (; i < this.length && unseen; i++) {
      if (this.validity && !bit(this.validity, this.indices.offset + i)) {
        if (value === null) { (rows ??= new Uint32Array(this.length))[count++] = i; }
        continue;
      }
      const code = Number(this.codes[i]);
      let match = dense ? dense[code] : sparse!.get(code);
      if (!match) {
        match = sameValue(this.dictionary.get(code), value) ? 2 : 1;
        unseen--;
        if (dense) dense[code] = match;
        else sparse!.set(code, match);
      }
      if (match === 2) { (rows ??= new Uint32Array(this.length))[count++] = i; }
    }
    // Once every code is known, a missing value cannot match a later row.
    if (!rows) { return value === null ? nullPositions(this.indices) : new Uint32Array(); }
    // Sparse lookups have more dictionary entries than rows, so only a
    // dense lookup can have exhausted the dictionary before the last row.
    for (; i < this.length; i++) {
      const valid = !this.validity || bit(this.validity, this.indices.offset + i);
      if (valid ? dense![Number(this.codes[i])] === 2 : value === null) { rows[count++] = i; }
    }
    // Let small results release the full-size scratch buffer.
    return count * 4 < rows.length ? rows.slice(0, count) : rows.subarray(0, count);
  }

  protected materialize(): Vector<T> {
    if (!containsUnion(this.type)) return vectorFromArray(this.toArray(), this.type);
    // get() exposes only the active value, which can itself look like a tag.
    // Decode each referenced entry once, retaining tags even inside containers.
    const entries = new Map<number, unknown>();
    const values = new Array<unknown>(this.length);
    for (let i = 0; i < this.length; i++) {
      const code = this.indices.isValid(i) ? Number(this.codes[i]) : -1;
      if (!entries.has(code)) {
        entries.set(code, code < 0 ? maskedValue(this.type) : DictionaryVector.inputValue(this.dictionary, code));
      }
      values[i] = entries.get(code);
    }
    return vectorFromArray(values, this.type);
  }
}

/** Build a UTF-8 dictionary in first-appearance order. */
export function dictionaryFromArray(values: readonly (string | null | undefined)[]): DictionaryVector<'utf8'> {
  const lookup = new Map<string, number>();
  const distinct: string[] = [];
  const codes = new Uint32Array(values.length);
  let validity: Uint8Array | undefined;
  let nullCount = 0;
  for (let i = 0; i < values.length; i++) {
    const item = values[i];
    if (item == null) {
      validity ??= new Uint8Array(Math.ceil(values.length / 8)).fill(255);
      validity[i >>> 3] = validity[i >>> 3]! & ~(1 << (i & 7));
      nullCount++;
      continue;
    }
    if (typeof item !== 'string') throw new TypeError('Expected a UTF-8 string');
    let code = lookup.get(item);
    if (code === undefined) {
      code = distinct.length;
      lookup.set(item, code);
      distinct.push(item);
    }
    codes[i] = code;
  }
  if (validity && (values.length & 7)) validity[validity.length - 1]! &= (1 << (values.length & 7)) - 1;
  const indices = makeVector('uint32', {
    length: codes.length, nullCount, buffers: [validity ?? new Uint8Array(), new Uint8Array(codes.buffer)], children: [],
  });
  return new DictionaryVector(indices, vectorFromArray(distinct, 'utf8'), checkedCodes);
}
