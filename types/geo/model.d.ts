export type Dimensions = 'XY' | 'XYZ' | 'XYM' | 'XYZM';
export declare const dimensions: readonly Dimensions[];
export declare const shapes: readonly ["Point", "LineString", "Polygon", "MultiPoint", "MultiLineString", "MultiPolygon", "GeometryCollection"];
export type Shape = (typeof shapes)[number];
export type NativeShape = Exclude<Shape, 'GeometryCollection'>;
type Point = readonly number[];
type Line = readonly Point[];
type Polygon = readonly Line[];
export type Geometry = {
    /** A GEOS identifier can be promoted to the column's CRS metadata. */
    readonly srid?: number;
    /** Three components describe XYZ by default. Use XYM for measures. */
    readonly dimensions?: Dimensions;
    /** Accepted as an alias for dimensions on GEOS model inputs. */
    readonly layout?: Dimensions;
} & ({
    readonly type: 'Point';
    readonly coordinates: Point;
} | {
    readonly type: 'LineString' | 'MultiPoint';
    readonly coordinates: Line;
} | {
    readonly type: 'Polygon' | 'MultiLineString';
    readonly coordinates: Polygon;
} | {
    readonly type: 'MultiPolygon';
    readonly coordinates: readonly Polygon[];
} | {
    readonly type: 'GeometryCollection';
    readonly geometries: readonly Geometry[];
});
export declare const children: Record<NativeShape, readonly string[]>;
export declare function expect(condition: unknown, message: string): asserts condition;
export declare function object(value: unknown): value is Record<string, unknown>;
export declare function width(n: number): Dimensions;
/** Validate geometry shape and resolve dimensions across nonempty members. */
export declare function inspectGeometry(geometry: unknown, expected?: Dimensions): {
    dimensions: Dimensions;
    empty: boolean;
};
export declare function tagged(geometry: Geometry, d: Dimensions): Geometry;
export {};
