import { RecordBatch, Table, field, schema, vectorFromArray, type Field, type Row } from '../index.js';
import { children, expect, inspectGeometry, object, tagged, type Geometry } from './model.js';
import { decodeWKB, encodeWKB } from './wkb.js';
import {
  extensionName,
  extensionMetadata,
  geometryField,
  inspectGeometryField,
  type GeometryInfo,
  type GeometryOptions,
} from './extension.js';

export interface TableOptions extends GeometryOptions {
  readonly column?: string;
  /** All attribute fields in output order, with explicit types for empty batches. */
  readonly fields?: readonly Field[];
}
type Native = Extract<GeometryInfo, { shape: string }>;

function convert(value: unknown, depth: number, column: Native, encode: boolean): unknown {
  if (depth > 0) {
    expect(Array.isArray(value), 'Expected a list of geometry members');
    return Array.from(value, v => convert(v, depth - 1, column, encode));
  }
  const { layout, axes } = column;
  if (encode) {
    expect(Array.isArray(value), 'Expected a coordinate tuple');
    const coords = value.length ? value : axes.map(() => NaN);
    if (layout === 'interleaved') {
      return coords;
    }
    const result: Record<string, number> = {};
    for (let i = 0; i < axes.length; i++) {
      result[axes[i]!] = coords[i] as number;
    }
    return result;
  }
  let coords: unknown[];
  if (layout === 'separated') {
    expect(object(value), 'Expected a coordinate struct');
    coords = axes.map(k => value[k]);
  } else {
    expect(Array.isArray(value) && value.length === axes.length, 'Expected a coordinate tuple');
    coords = value;
  }
  if (coords.every(Number.isNaN)) {
    return [];
  }
  expect(coords.every(Number.isFinite), 'Expected finite coordinates or an all-NaN empty point');
  return coords;
}

export function encodeGeometry(value: Geometry | null, info: GeometryInfo): unknown {
  if (value === null) {
    expect(info.nullable, 'Null in a required geometry column');
    return null;
  }
  if (info.encoding === 'wkb') {
    return encodeWKB(value);
  }
  expect(value.type === info.shape, 'Expected ' + info.shape + ' in ' + info.column);
  inspectGeometry(value, info.dimensions);
  return convert(value.coordinates, children[info.shape].length, info, true);
}

export function decodeGeometry(value: unknown, info: GeometryInfo): Geometry | null {
  if (value === null) {
    expect(info.nullable, 'Null in a required geometry column');
    return null;
  }
  if (info.encoding === 'wkb') {
    expect(value instanceof Uint8Array, 'Expected binary WKB storage');
    return decodeWKB(value);
  }
  const coordinates = convert(value, children[info.shape].length, info, false);
  return tagged({ type: info.shape, coordinates } as Geometry, info.dimensions);
}

export function geometryTable(rows: readonly Readonly<Row>[], options: TableOptions = {}): Table {
  const column = options.column ?? 'geometry';
  let srid: number | undefined;
  for (const row of rows) {
    const g = row?.[column];
    if (object(g) && g.srid !== undefined) {
      expect(typeof g.srid === 'number' && Number.isSafeInteger(g.srid), 'Expected an integer SRID');
      expect(srid === undefined || srid === g.srid, 'Mixed SRIDs in one geometry column');
      srid = g.srid;
    }
  }
  if (srid !== undefined && options.metadata?.crs_type === 'srid') {
    expect(options.metadata.crs === String(srid), 'Conflicting SRID metadata');
  }
  const metadata =
    srid !== undefined && options.metadata?.crs === undefined
      ? { ...options.metadata, crs: String(srid), crs_type: 'srid' as const }
      : options.metadata;
  const geometry = geometryField(column, { ...options, ...(metadata ? { metadata } : {}) });
  const info = inspectGeometryField(geometry);
  const names = new Set(options.fields?.map(f => f.name));
  expect(!names.has(column), 'Geometry column overlaps attributes');
  const encoded = rows.map((row, i) => {
    expect(object(row) && Object.hasOwn(row, column), 'Expected ' + column + ' at row ' + i);
    for (const key of Object.keys(row)) {
      if (key === column) {
        continue;
      }
      if (options.fields) {
        expect(names.has(key), 'Unexpected attribute ' + key);
      } else {
        names.add(key);
      }
    }
    try {
      const g = row[column] as Geometry | null;
      if (g !== null && info.encoding === 'wkb' && options.dimensions) {
        return encodeWKB(g, { dimensions: options.dimensions });
      }
      return encodeGeometry(g, info);
    } catch (error) {
      throw new TypeError('Invalid ' + column + ' at row ' + i + ': ' + (error as Error).message, {
        cause: error,
      });
    }
  });
  const fields: Field[] = [],
    vectors = [];
  for (const name of names) {
    const values = rows.map(row => (Object.hasOwn(row, name) ? row[name] : null));
    const f = options.fields?.[fields.length];
    const vector = f ? vectorFromArray(values, f.type) : vectorFromArray(values);
    fields.push(f ?? field(name, vector.type));
    vectors.push(vector);
  }
  expect(names.size === (options.fields?.length ?? names.size), 'Duplicate attribute name');
  vectors.push(vectorFromArray(encoded, geometry.type));
  const s = schema([...fields, geometry]);
  return new Table(s, [new RecordBatch(s, vectors)]);
}

export function geometryInfo(table: Table | RecordBatch, column?: string): GeometryInfo {
  if (column === undefined) {
    const fields = table.schema.fields.filter(f => f.metadata[extensionName]?.startsWith('geoarrow.'));
    expect(fields.length === 1, 'Select exactly one geometry column');
    return inspectGeometryField(fields[0]!);
  }
  const f = table.schema.fields.find(f => f.name === column);
  expect(f, 'Unknown geometry column ' + column);
  return inspectGeometryField(f);
}

export function* iterGeometryRows(table: Table | RecordBatch, column?: string): IterableIterator<Row> {
  const info = geometryInfo(table, column);
  let i = 0;
  for (const row of table) {
    try {
      row[info.column] = decodeGeometry(row[info.column], info);
    } catch (error) {
      throw new TypeError('Invalid ' + info.column + ' at row ' + i + ': ' + (error as Error).message, {
        cause: error,
      });
    }
    yield row;
    i++;
  }
}

export function geometryRows(table: Table | RecordBatch, column?: string): Row[] {
  return Array.from(iterGeometryRows(table, column));
}

/** Reencode the selected column in each batch and reuse all attribute vectors. */
export function transcode(table: Table, options: Omit<TableOptions, 'fields' | 'metadata' | 'nullable'>): Table {
  const source = geometryInfo(table, options.column);
  const target = geometryField(source.column, {
    ...options,
    nullable: source.nullable,
    metadata: source.metadata,
    ...(options.dimensions === undefined && source.encoding !== 'wkb' ? { dimensions: source.dimensions } : {}),
  });
  const dest = inspectGeometryField(target);
  const index = table.schema.fields.findIndex(f => f.name === source.column);
  const fields = [...table.schema.fields];
  const extra = { ...fields[index]!.metadata };
  delete extra[extensionMetadata];
  fields[index] = { ...target, metadata: { ...extra, ...target.metadata } };
  const s = schema(fields, table.schema.metadata);
  return new Table(
    s,
    table.batches.map(batch => {
      const vectors = [...batch.columns],
        current = vectors[index]!;
      const values = Array.from({ length: batch.numRows }, (_, i) => {
        const geometry = decodeGeometry(current.get(i), source);
        if (geometry !== null && dest.encoding === 'wkb' && options.dimensions) {
          const axes = source.encoding === 'wkb' ? inspectGeometry(geometry).dimensions : source.dimensions;
          expect(axes === options.dimensions, 'Expected ' + options.dimensions + ' coordinates');
        }
        return encodeGeometry(geometry, dest);
      });
      vectors[index] = vectorFromArray(values, target.type);
      return new RecordBatch(s, vectors, batch.numRows, batch.metadata);
    }),
    table.fileMetadata,
  );
}
