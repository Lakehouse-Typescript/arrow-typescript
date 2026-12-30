import { DeferredVector } from './deferred.js';
import { type DataType, type ValueOf } from './schema.js';
import { Vector } from './vector.js';
export declare class ChunkedVector<T extends DataType = DataType> extends DeferredVector<T> {
    #private;
    readonly chunks: readonly Vector<T>[];
    private readonly ends;
    constructor(type: T, chunks: readonly Vector<T>[]);
    private locate;
    get(index: number): ValueOf<T> | null;
    isValid(index: number): boolean;
    slice(start?: number, end?: number): Vector<T>;
    protected materialize(): Vector<T>;
    toArray(): (ValueOf<T> | null)[];
    [Symbol.iterator](): IterableIterator<ValueOf<T> | null>;
}
