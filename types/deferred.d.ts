import { Vector } from './vector.js';
import type { DataType } from './schema.js';
export declare abstract class DeferredVector<T extends DataType> extends Vector<T> {
    private materialized?;
    protected constructor(type: T, length: number, nullCount: number);
    protected abstract materialize(): Vector<T>;
    compact(): Vector<T>;
    get buffers(): readonly Uint8Array[];
    get children(): readonly Vector[];
}
