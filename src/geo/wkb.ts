import { dimensions, expect, inspectGeometry, shapes, tagged, type Dimensions, type Geometry } from './model.js';

/** ISO WKB, with explicit byte order and the 1000/2000/3000 dimension offsets. */
export function encodeWKB(
  geometry: Geometry,
  options: { littleEndian?: boolean; dimensions?: Dimensions } = {},
): Uint8Array {
  const d = inspectGeometry(geometry, options.dimensions).dimensions;
  const le = options.littleEndian ?? true;
  expect(typeof le === 'boolean' && dimensions.includes(d), 'Invalid WKB options');
  let view = new DataView(new ArrayBuffer(128)),
    i = 0;
  function reserve(size: number) {
    if (i + size <= view.byteLength) {
      return;
    }
    const bytes = new Uint8Array(Math.max(i + size, view.byteLength * 2));
    bytes.set(new Uint8Array(view.buffer));
    view = new DataView(bytes.buffer);
  }
  function u32(n: number) {
    reserve(4);
    view.setUint32(i, n, le);
    i += 4;
  }
  function point(p: readonly number[]) {
    reserve(d.length * 8);
    for (let j = 0; j < d.length; j++) {
      view.setFloat64(i, p[j] ?? NaN, le);
      i += 8;
    }
  }
  function line(l: readonly (readonly number[])[]) {
    u32(l.length);
    for (const p of l) {
      point(p);
    }
  }
  function write(g: Geometry) {
    reserve(1);
    view.setUint8(i++, Number(le));
    u32(shapes.indexOf(g.type) + 1 + dimensions.indexOf(d) * 1000);
    if (g.type === 'Point') {
      return point(g.coordinates);
    }
    if (g.type === 'LineString') {
      return line(g.coordinates);
    }
    if (g.type === 'GeometryCollection') {
      u32(g.geometries.length);
      for (const member of g.geometries) {
        write(member);
      }
      return;
    }
    u32(g.coordinates.length);
    switch (g.type) {
      case 'Polygon':
        for (const ring of g.coordinates) {
          line(ring);
        }
        break;
      case 'MultiPoint':
        for (const coordinates of g.coordinates) {
          write({ type: 'Point', coordinates });
        }
        break;
      case 'MultiLineString':
        for (const coordinates of g.coordinates) {
          write({ type: 'LineString', coordinates });
        }
        break;
      case 'MultiPolygon':
        for (const coordinates of g.coordinates) {
          write({ type: 'Polygon', coordinates });
        }
        break;
    }
  }
  write(geometry);
  return new Uint8Array(view.buffer, 0, i).slice();
}

export function decodeWKB(bytes: Uint8Array): Geometry {
  expect(bytes instanceof Uint8Array, 'Expected WKB bytes');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let i = 0;
  function need(size: number) {
    if (size > view.byteLength - i) {
      throw new RangeError('Truncated WKB at offset ' + i);
    }
  }
  function read(depth: number, expected?: Dimensions): Geometry {
    expect(depth < 64, 'Geometry nesting exceeds 64 levels');
    need(5);
    const flag = view.getUint8(i++);
    expect(flag <= 1, 'Invalid WKB byte order');
    const le = flag === 1;
    function u32() {
      need(4);
      const n = view.getUint32(i, le);
      i += 4;
      return n;
    }
    const code = u32(),
      axes = dimensions[Math.floor(code / 1000)],
      type = shapes[(code % 1000) - 1];
    expect(axes && type, 'Unsupported ISO WKB code ' + code);
    expect(!expected || axes === expected, 'Inconsistent child dimensions');
    const d = axes;
    function many<T>(size: number, one: () => T): T[] {
      const n = u32();
      need(n * size);
      const values: T[] = [];
      for (let j = 0; j < n; j++) {
        values.push(one());
      }
      return values;
    }
    function point() {
      need(d.length * 8);
      const p: number[] = [];
      for (let j = 0; j < d.length; j++) {
        p.push(view.getFloat64(i, le));
        i += 8;
      }
      return p;
    }
    const line = () => many(8 * d.length, point);
    const child = () => read(depth + 1, d);
    let g: Geometry;
    switch (type) {
      case 'Point': {
        const p = point();
        g = { type, coordinates: p.every(Number.isNaN) ? [] : p };
        break;
      }
      case 'LineString':
        g = { type, coordinates: line() };
        break;
      case 'Polygon':
        g = { type, coordinates: many(4, line) };
        break;
      case 'GeometryCollection':
        g = { type, geometries: many(5, child) };
        break;
      default: {
        const coordinates = many(5, () => {
          const member = child();
          expect(
            member.type !== 'GeometryCollection' && 'Multi' + member.type === type,
            'Incorrect WKB child type',
          );
          return member.coordinates;
        });
        g = { type, coordinates } as Geometry;
      }
    }
    // Validate once at the root to keep a nested collection linear to decode.
    if (depth === 0) {
      return tagged(g, d);
    }
    return g;
  }
  const geometry = read(0);
  expect(i === view.byteLength, 'Unexpected trailing WKB bytes');
  return geometry;
}
