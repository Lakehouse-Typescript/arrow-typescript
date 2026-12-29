import { type Dimensions, type Geometry } from './model.js';
/** ISO WKB, with explicit byte order and the 1000/2000/3000 dimension offsets. */
export declare function encodeWKB(geometry: Geometry, options?: {
    littleEndian?: boolean;
    dimensions?: Dimensions;
}): Uint8Array;
export declare function decodeWKB(bytes: Uint8Array): Geometry;
