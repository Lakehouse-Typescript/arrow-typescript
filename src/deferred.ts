import { Vector } from './vector.js';
import type { DataType } from './schema.js';

// Logical vectors retain their source buffers until physical buffers are requested.
export abstract class DeferredVector<T extends DataType> extends Vector<T> {
  private materialized?: Vector<T>;

  protected constructor(type: T, length: number, nullCount: number) {
    super(type, { deferred: true, length, nullCount, buffers: [], children: [] });
  }

  protected abstract materialize(): Vector<T>;
  override compact(): Vector<T> { return this.materialized ??= this.materialize(); }
  override get buffers(): readonly Uint8Array[] { return this.compact().buffers; }
  override get children(): readonly Vector[] { return this.compact().children; }
}
