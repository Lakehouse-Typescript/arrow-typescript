import { field, struct, type DataType, type Field } from '../index.js';
import { children, dimensions, expect, object, width, type Dimensions, type NativeShape } from './model.js';

export const extensionName = 'ARROW:extension:name';
export const extensionMetadata = 'ARROW:extension:metadata';
export type Encoding = 'wkb' | Lowercase<NativeShape>;
export type Layout = 'separated' | 'interleaved';
export interface GeoMetadata {
  readonly crs?: string | Readonly<Record<string, unknown>>;
  readonly crs_type?: 'projjson' | 'wkt2:2019' | 'authority_code' | 'srid';
  readonly edges?: 'spherical' | 'vincenty' | 'thomas' | 'andoyer' | 'karney';
  readonly [key: string]: unknown;
}
export interface GeometryOptions {
  readonly encoding?: Encoding;
  readonly dimensions?: Dimensions;
  readonly layout?: Layout;
  readonly nullable?: boolean;
  readonly metadata?: GeoMetadata;
}
export type GeometryInfo = {
  column: string;
  nullable: boolean;
  metadata: GeoMetadata;
} & (
  | { encoding: 'wkb' }
  | {
      encoding: Exclude<Encoding, 'wkb'>;
      shape: NativeShape;
      dimensions: Dimensions;
      axes: readonly string[];
      layout: Layout;
    }
);

function metadata(value: unknown): GeoMetadata {
  expect(object(value), 'Expected JSON object for GeoArrow metadata');
  const { crs, crs_type: kind, edges } = value;
  if (crs !== undefined) {
    expect(
      object(crs) || (typeof crs === 'string' && crs.trim().length > 0),
      'Expected a PROJJSON object or a CRS string',
    );
    if (typeof crs === 'string' && crs.trimStart().startsWith('{')) {
      const parsed: unknown = JSON.parse(crs);
      expect(object(parsed), 'Expected serialized PROJJSON');
      return metadata({ ...value, crs: parsed });
    }
  }
  if (kind !== undefined) {
    expect(
      kind === 'projjson' || kind === 'wkt2:2019' || kind === 'authority_code' || kind === 'srid',
      'Invalid crs_type',
    );
    expect(
      kind === 'projjson' ? object(crs) : typeof crs === 'string',
      'CRS representation disagrees with crs_type',
    );
  }
  if (edges !== undefined) {
    expect(
      ['spherical', 'vincenty', 'thomas', 'andoyer', 'karney'].some(e => e === edges),
      'Invalid GeoArrow edge interpretation',
    );
  }
  return value as GeoMetadata;
}
function shapeOf(encoding: string) {
  const shape = (Object.keys(children) as NativeShape[]).find(s => s.toLowerCase() === encoding);
  expect(shape, 'Unsupported GeoArrow encoding ' + encoding);
  return shape;
}

export function geometryField(name = 'geometry', options: GeometryOptions = {}): Field {
  expect(name.length > 0, 'A geometry field needs a name');
  const { encoding = 'wkb', dimensions: axes = 'XY', layout = 'separated', nullable = true } = options;
  expect(dimensions.includes(axes), 'Invalid dimensions');
  expect(layout === 'separated' || layout === 'interleaved', 'Invalid coordinate layout');
  const data = metadata(options.metadata ?? {});
  let type: DataType = 'binary';
  if (encoding !== 'wkb') {
    const shape = shapeOf(encoding);
    const lower = axes.toLowerCase();
    type =
      layout === 'separated'
        ? struct(Array.from(lower, c => field(c, 'float64', false)))
        : { kind: 'fixedSizeList', size: axes.length, child: field(lower, 'float64', false) };
    for (const name of [...children[shape]].reverse()) {
      type = { kind: 'list', child: field(name, type, false) };
    }
  }
  return field(name, type, nullable, {
    [extensionName]: 'geoarrow.' + encoding,
    ...(Object.keys(data).length ? { [extensionMetadata]: JSON.stringify(data) } : {}),
  });
}

/** Read geometry semantics from the field itself, including a third measure axis. */
export function inspectGeometryField(f: Field): GeometryInfo {
  const name = f.metadata[extensionName];
  expect(name?.startsWith('geoarrow.'), 'Expected a GeoArrow extension on ' + f.name);
  const encoding = name!.slice('geoarrow.'.length) as Encoding;
  const raw = f.metadata[extensionMetadata];
  const info = {
    column: f.name,
    nullable: f.nullable,
    metadata: metadata(raw === undefined || raw === '' ? {} : JSON.parse(raw)),
  };
  let type = f.type;
  if (encoding === 'wkb') {
    expect(type === 'binary' || type === 'binaryView' || type === 'largeBinary', 'WKB requires binary storage');
    return { ...info, encoding };
  }
  const shape = shapeOf(encoding);
  for (const name of children[shape]) {
    expect(
      typeof type === 'object' && (type.kind === 'list' || type.kind === 'largeList'),
      'Expected a list of ' + name,
    );
    type = type.child.type;
  }
  expect(typeof type === 'object', 'Expected GeoArrow coordinate storage');
  let axes: string[], layout: Layout, d: Dimensions;
  if (type.kind === 'struct') {
    expect(
      type.fields.every(f => f.type === 'float64'),
      'Coordinates require float64 children',
    );
    axes = type.fields.map(f => f.name);
    expect(new Set(axes).size === axes.length, 'Duplicate coordinate axes');
    d = width(axes.length);
    if (axes.length === 3) {
      const third = axes[2]!.toLowerCase();
      expect(third === 'z' || third === 'm', 'Three axes require a z or m child');
      if (third === 'm') {
        d = 'XYM';
      }
    }
    const expected = d.toLowerCase();
    axes.forEach((axis, i) => {
      if (/^[xyzm]$/i.test(axis)) {
        expect(axis.toLowerCase() === expected[i], 'Unexpected coordinate order');
      }
    });
    layout = 'separated';
  } else {
    expect(
      type.kind === 'fixedSizeList' && type.child.type === 'float64',
      'Expected a struct or a fixed-size float64 list',
    );
    const tag = type.child.name.toUpperCase();
    d = width(type.size);
    if (type.size === 3) {
      expect(tag === 'XYZ' || tag === 'XYM', 'Three components require an xyz or xym child');
      d = tag;
    }
    if (dimensions.some(axis => axis === tag)) {
      expect(tag === d, 'Coordinate width disagrees with axis label');
    }
    axes = Array.from(d.toLowerCase());
    layout = 'interleaved';
  }
  return { ...info, encoding, shape, dimensions: d, axes, layout };
}
