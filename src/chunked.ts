import { DeferredVector } from './deferred.js';
import { equal, type DataType, type ValueOf } from './schema.js';
import { sliceBounds, Vector } from './vector.js';

export class ChunkedVector<T extends DataType = DataType> extends DeferredVector<T> {
  readonly chunks: readonly Vector<T>[];
  private readonly ends: number[];
  #last = 0;

  constructor(type: T, chunks: readonly Vector<T>[]) {
    let length = 0, nulls = 0;
    const ends: number[] = [];
    const parts: Vector<T>[] = [];
    for (const chunk of chunks) {
      if (!equal(type, chunk.type)) throw new TypeError('Column type mismatch');
      if (!chunk.length) continue;
      length += chunk.length;
      nulls += chunk.nullCount;
      ends.push(length);
      parts.push(chunk);
    }
    if (!Number.isSafeInteger(length)) throw new RangeError('Column length exceeds safe integer range');
    super(type, length, nulls);
    this.ends = ends;
    this.chunks = parts;
  }

  private locate(index: number): number {
    let i = this.#last;
    if (index < this.ends[i]! && (i === 0 || index >= this.ends[i - 1]!)) return i;
    if (index === this.ends[i]) { return this.#last = i + 1; }
    let lo = 0, hi = this.ends.length;
    while (lo < hi) {
      i = Math.floor((lo + hi) / 2);
      if (index < this.ends[i]!) hi = i;
      else lo = i + 1;
    }
    return this.#last = lo;
  }

  override get(index: number): ValueOf<T> | null {
    if (index < 0 || index >= this.length || !Number.isInteger(index)) return null;
    const i = this.locate(index);
    return this.chunks[i]!.get(index - (i ? this.ends[i - 1]! : 0));
  }

  override isValid(index: number): boolean {
    if (index < 0 || index >= this.length || !Number.isInteger(index)) return false;
    const i = this.locate(index);
    return this.chunks[i]!.isValid(index - (i ? this.ends[i - 1]! : 0));
  }

  override slice(start = 0, end = this.length): Vector<T> {
    const [first, last] = sliceBounds(this.length, start, end);
    const parts: Vector<T>[] = [];
    if (first < last) {
      for (let i = this.locate(first); i < this.chunks.length; i++) {
        const base = i ? this.ends[i - 1]! : 0;
        if (base >= last) break;
        const chunk = this.chunks[i]!;
        parts.push(first <= base && last >= this.ends[i]! ? chunk : chunk.slice(Math.max(0, first - base), last - base));
      }
    }
    return parts.length === 1 ? parts[0]! : new ChunkedVector(this.type, parts);
  }

  protected materialize(): Vector<T> {
    if (this.chunks.length === 1) return this.chunks[0]!.compact();
    return Vector.concat(this.type, this.chunks);
  }

  override toArray(): (ValueOf<T> | null)[] {
    const values = new Array<ValueOf<T> | null>(this.length);
    let row = 0;
    for (const chunk of this.chunks) {
      for (let i = 0; i < chunk.length; i++) { values[row++] = chunk.get(i); }
    }
    return values;
  }

  override *[Symbol.iterator](): IterableIterator<ValueOf<T> | null> {
    for (const chunk of this.chunks) yield* chunk;
  }
}
