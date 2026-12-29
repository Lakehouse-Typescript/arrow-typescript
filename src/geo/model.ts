export type Dimensions = 'XY' | 'XYZ' | 'XYM' | 'XYZM';
export const dimensions: readonly Dimensions[] = ['XY', 'XYZ', 'XYM', 'XYZM'];
export const shapes = [
  'Point',
  'LineString',
  'Polygon',
  'MultiPoint',
  'MultiLineString',
  'MultiPolygon',
  'GeometryCollection',
] as const;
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
} & (
  | { readonly type: 'Point'; readonly coordinates: Point }
  | { readonly type: 'LineString' | 'MultiPoint'; readonly coordinates: Line }
  | { readonly type: 'Polygon' | 'MultiLineString'; readonly coordinates: Polygon }
  | { readonly type: 'MultiPolygon'; readonly coordinates: readonly Polygon[] }
  | { readonly type: 'GeometryCollection'; readonly geometries: readonly Geometry[] }
);

export const children: Record<NativeShape, readonly string[]> = {
  Point: [],
  LineString: ['vertices'],
  Polygon: ['rings', 'vertices'],
  MultiPoint: ['points'],
  MultiLineString: ['linestrings', 'vertices'],
  MultiPolygon: ['polygons', 'rings', 'vertices'],
};

export function expect(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new TypeError(message);
  }
}
export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function width(n: number): Dimensions {
  expect(n === 2 || n === 3 || n === 4, 'Expected two, three or four ordinates');
  if (n === 2) {
    return 'XY';
  }
  return n === 3 ? 'XYZ' : 'XYZM';
}

/** Validate geometry shape and resolve dimensions across nonempty members. */
export function inspectGeometry(geometry: unknown, expected?: Dimensions) {
  expect(expected === undefined || dimensions.includes(expected), 'Invalid dimensions');
  let axes = expected,
    empty = true;
  function position(p: unknown, allowEmpty: boolean) {
    expect(Array.isArray(p), 'Expected a position array');
    if (allowEmpty && p.length === 0) {
      return;
    }
    axes ??= width(p.length);
    expect(p.length === axes.length, 'Expected ' + axes + ' coordinates');
    for (const n of p) {
      expect(Number.isFinite(n), 'Expected finite ordinates');
    }
    empty = false;
  }
  function line(l: unknown, ring = false) {
    expect(Array.isArray(l), 'Expected a line array');
    if (ring) {
      expect(l.length >= 4, 'A polygon ring needs at least four positions');
      const a = l[0],
        b = l[l.length - 1];
      expect(Array.isArray(a) && Array.isArray(b) && a[0] === b[0] && a[1] === b[1], 'Expected a closed ring');
    } else {
      expect(l.length !== 1, 'A line needs zero or at least two positions');
    }
    for (const p of l) {
      position(p, false);
    }
  }
  function polygon(v: unknown) {
    expect(Array.isArray(v), 'Expected a polygon array');
    for (const r of v) {
      line(r, true);
    }
  }
  function visit(g: unknown, depth: number) {
    expect(depth < 64, 'Geometry nesting exceeds 64 levels');
    expect(object(g) && shapes.some(t => t === g.type), 'Expected a geometry');
    if (g.srid !== undefined) {
      expect(Number.isSafeInteger(g.srid), 'Expected an integer SRID');
    }
    const d = g.dimensions ?? g.layout;
    if (d !== undefined) {
      expect(
        dimensions.some(t => t === d),
        'Invalid dimensions',
      );
      expect(g.layout === undefined || g.layout === d, 'Inconsistent geometry layout');
      expect(!axes || d === axes, 'Mixed coordinate dimensions');
      axes = d as Dimensions;
    }
    if (g.type === 'GeometryCollection') {
      expect(Array.isArray(g.geometries), 'Expected a geometry collection');
      for (const child of g.geometries) {
        visit(child, depth + 1);
      }
      return;
    }
    const c = g.coordinates;
    expect(Array.isArray(c), 'Expected coordinates');
    switch (g.type) {
      case 'Point':
        position(c, true);
        break;
      case 'LineString':
        line(c);
        break;
      case 'Polygon':
        polygon(c);
        break;
      case 'MultiPoint':
        for (const p of c) {
          position(p, true);
        }
        break;
      case 'MultiLineString':
        for (const l of c) {
          line(l);
        }
        break;
      case 'MultiPolygon':
        for (const p of c) {
          polygon(p);
        }
        break;
    }
  }
  visit(geometry, 0);
  return { dimensions: axes ?? 'XY', empty };
}

export function tagged(geometry: Geometry, d: Dimensions): Geometry {
  const { empty } = inspectGeometry(geometry, d);
  return d === 'XYM' || (empty && d !== 'XY') ? { ...geometry, dimensions: d } : geometry;
}
