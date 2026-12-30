import { DeferredVector } from './deferred.js';
import { type DataType, type TypedArray, type ValueOf } from './schema.js';
import { type Vector } from './vector.js';
export declare function indexData(indices: Vector): TypedArray;
declare const checkedCodes: unique symbol;
export declare class DictionaryVector<T extends DataType = DataType> extends DeferredVector<T> {
    readonly indices: Vector;
    readonly dictionary: Vector<T>;
    private readonly codes;
    private readonly validity;
    private readonly strings;
    constructor(indices: Vector, dictionary: Vector<T>, checked?: typeof checkedCodes);
    isValid(index: number): boolean;
    get(index: number): ValueOf<T> | null;
    slice(start?: number, end?: number): DictionaryVector<T>;
    /** Return matching row positions. Every dictionary entry is compared at most once. */
    indicesOf(value: ValueOf<T> | null): Uint32Array;
    protected materialize(): Vector<T>;
}
/** Build a UTF-8 dictionary in first-appearance order. */
export declare function dictionaryFromArray(values: readonly (string | null | undefined)[]): DictionaryVector<'utf8'>;
export {};
