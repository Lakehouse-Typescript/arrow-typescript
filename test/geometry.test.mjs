import assert from 'node:assert/strict';
import test from 'node:test';
import { field, schema, tableFromArrays, tableFromIPC, tableToIPC } from 'arrow-typescript';
import {
  encodeWKB,
  decodeWKB,
  geometryField,
  geometryTable,
  geometryInfo,
  geometryRows,
  inspectGeometryField,
  transcode,
  extensionName,
  extensionMetadata,
  decodeGeometry,
  inspectGeometry,
} from 'arrow-typescript/geo';

function fixtures(d) {
  const p = (x, y) => [x, y, ...(d.includes('Z') ? [5] : []), ...(d.includes('M') ? [40] : [])];
  const a = p(1.2, -3.4),
    b = p(10, 90),
    c = p(40, 75);
  const line = [a, b],
    ring = [a, b, c, a];
  return Object.entries({
    Point: a,
    LineString: line,
    Polygon: [ring],
    MultiPoint: [a, [], b],
    MultiLineString: [line, []],
    MultiPolygon: [[ring], []],
  }).map(([type, coordinates]) => ({ type, coordinates, ...(d === 'XYM' ? { dimensions: d } : {}) }));
}
const hi = 9223372036854775807n;
const metadata = { crs: 'OGC:CRS84', crs_type: 'authority_code', edges: 'spherical' };
for (const d of ['XY', 'XYZ', 'XYM', 'XYZM']) {
  for (const shape of fixtures(d)) {
    for (const layout of ['separated', 'interleaved']) {
      test(d + ' ' + shape.type + ' ' + layout + ' round trips through Arrow file, stream and ISO WKB', () => {
        const empty = { type: shape.type, coordinates: [], ...(d === 'XY' ? {} : { dimensions: d }) };
        const rows = [
          { id: hi, pos: shape },
          { id: hi - 1n, pos: null },
          { id: -hi - 1n, pos: empty },
        ];
        const encoding = shape.type.toLowerCase();
        const options = { column: 'pos', encoding, dimensions: d, layout, metadata };
        const input = geometryTable(rows, options);
        const table = input.slice(0, 1).concat(input.slice(1));
        assert.equal(table.batches.length, 2);
        assert.equal(geometryInfo(table).dimensions, d);
        assert.equal(geometryInfo(table).layout, layout);
        assert.deepEqual(geometryInfo(table).metadata, metadata);
        for (const format of ['file', 'stream']) {
          const output = tableFromIPC(tableToIPC(table, format));
          assert.deepEqual(geometryRows(output), rows);
          assert.deepEqual(geometryRows(output.slice(1)), rows.slice(1));
        }
        const wkb = transcode(table, { encoding: 'wkb' });
        assert.equal(wkb.batches[0].columns[0], table.batches[0].columns[0]);
        assert.deepEqual(geometryRows(wkb), rows);
        assert.deepEqual(geometryRows(transcode(wkb, options)), rows);
        for (const littleEndian of [true, false]) {
          const bytes = encodeWKB(shape, { littleEndian });
          const padded = new Uint8Array(bytes.length + 3);
          padded.set(bytes, 2);
          assert.deepEqual(decodeWKB(padded.subarray(2, -1)), shape);
          assert.throws(() => decodeWKB(bytes.slice(0, -1)), /Truncated/);
        }
      });
    }
  }
}

test('nested geometry collections and empty points survive big-endian WKB', () => {
  const g = {
    type: 'GeometryCollection',
    geometries: [
      ...fixtures('XY'),
      { type: 'GeometryCollection', geometries: [{ type: 'Point', coordinates: [] }] },
    ],
  };
  for (const littleEndian of [true, false]) {
    assert.deepEqual(decodeWKB(encodeWKB(g, { littleEndian })), g);
  }
  const rows = [{ geometry: g }, { geometry: null }, { geometry: fixtures('XYZ')[0] }];
  const table = geometryTable(rows);
  assert.deepEqual(geometryRows(tableFromIPC(tableToIPC(table))), rows);
  assert.throws(() => transcode(table, { encoding: 'point' }), /Expected Point/);
});

test('invalid WKB reports bad order, member type, excess bytes, truncation and nesting', () => {
  const point = { type: 'Point', coordinates: [1, 2] };
  assert.equal(Buffer.from(encodeWKB(point)).toString('hex'), '0101000000000000000000f03f0000000000000040');
  assert.throws(() => decodeWKB(Uint8Array.of(2, 1, 0, 0, 0)), /byte order/);
  assert.throws(() => decodeWKB(Uint8Array.of(1, 9, 0, 0, 0)), /Unsupported/);
  assert.throws(() => decodeWKB(Uint8Array.of(1, 2, 0, 0, 0, 255, 255, 255, 255)), /Truncated/);
  assert.throws(() => decodeWKB(Uint8Array.of(...encodeWKB(point), 0)), /trailing/);
  const wrong = encodeWKB({ type: 'MultiPoint', coordinates: [[0, 0]] });
  wrong[1] = 5;
  assert.throws(() => decodeWKB(wrong), /child type/);
  const deep = new Uint8Array(65 * 9);
  for (let i = 0; i < 65; i++) {
    deep.set([1, 7, 0, 0, 0, 1, 0, 0, 0], i * 9);
  }
  assert.throws(() => decodeWKB(deep), /nesting/);
  const corrupt = encodeWKB(point);
  new DataView(corrupt.buffer).setFloat64(5, NaN, true);
  assert.throws(() => decodeWKB(corrupt), /finite/);
});

test('geometry schema rejects malformed input and keeps physical names independent', () => {
  assert.throws(() => geometryTable([{ geometry: null }], { nullable: false }), /required/);
  assert.throws(() => geometryTable([{ geometry: null, id: 1 }], { fields: [] }), /Unexpected attribute/);
  assert.throws(() => geometryTable([{}]), /row 0/);
  assert.throws(() => geometryTable([{ geometry: null }], { fields: [field('geometry', 'utf8')] }), /overlaps/);
  assert.throws(
    () => geometryTable([{ geometry: { type: 'Point', coordinates: [0, 1, 2] } }], { encoding: 'point' }),
    /XY coordinates/,
  );
  assert.throws(() => geometryField('geom', { encoding: 'arc' }), /Unsupported/);
  assert.throws(() => inspectGeometry({ type: 'LineString', coordinates: [[1, 2]] }), /line needs/);
  assert.throws(
    () =>
      inspectGeometry({
        type: 'Polygon',
        coordinates: [
          [
            [0, 0],
            [1, 2],
            [2, 2],
            [0, 1],
          ],
        ],
      }),
    /closed/,
  );
  assert.throws(
    () =>
      inspectGeometry({
        type: 'MultiPoint',
        coordinates: [
          [1, 2],
          [1, 2, 3],
        ],
      }),
    /coordinates/,
  );
  const f = geometryField('shape', { encoding: 'polygon' });
  assert.equal(f.type.child.name, 'rings');
  assert.equal(f.type.child.type.child.name, 'vertices');
  assert.equal(f.type.child.type.child.nullable, false);
  assert.deepEqual(f.type.child.metadata, {});
  const a = geometryTable([{ 'a/b': 5n, shape: null }], { column: 'shape' });
  assert.throws(() => geometryInfo(a, 'other'), /Unknown/);
  assert.throws(() => geometryInfo(a.select(['a/b'])), /Select/);
  assert.deepEqual(geometryRows(a), [{ 'a/b': 5n, shape: null }]);
});

test('extension metadata, ambiguous measures and invalid storage', () => {
  const crs = { name: 'projected', type: 'ProjectedCRS' };
  const f = geometryField('geom', {
    encoding: 'point',
    metadata: { crs: JSON.stringify(crs), crs_type: 'projjson' },
  });
  assert.deepEqual(inspectGeometryField(f).metadata.crs, crs);
  assert.throws(() => geometryField('geom', { metadata: { crs: 'x', crs_type: 'projjson' } }), /disagrees/);
  assert.throws(() => geometryField('geom', { metadata: { edges: 'infinite' } }), /edge/);
  const name = { [extensionName]: 'geoarrow.point' };
  assert.throws(() => inspectGeometryField(field('p', 'int32', true, name)), /coordinate storage/);
  assert.throws(
    () => inspectGeometryField({ ...f, metadata: { ...name, [extensionMetadata]: '[]' } }),
    /JSON object/,
  );
  assert.throws(
    () =>
      inspectGeometryField(
        field('p', { kind: 'fixedSizeList', size: 3, child: field('item', 'float64') }, true, name),
      ),
    /xym/,
  );
  assert.throws(
    () =>
      inspectGeometryField(
        field('p', { kind: 'struct', fields: [field('y', 'float64'), field('x', 'float64')] }, true, name),
      ),
    /order/,
  );
  const info = inspectGeometryField(f);
  assert.throws(() => decodeGeometry({ x: 1, y: null }, info), /finite/);
  assert.throws(() => decodeGeometry({ x: NaN, y: 1 }, info), /finite/);
  const g = field('p', { kind: 'largeList', child: field('other', f.type, false) }, true, {
    [extensionName]: 'geoarrow.linestring',
  });
  const t = tableFromArrays(
    {
      p: [
        [
          { x: 1, y: 2 },
          { x: 3, y: 4 },
        ],
      ],
    },
    schema([g]),
  );
  assert.deepEqual(geometryRows(t), [
    {
      p: {
        type: 'LineString',
        coordinates: [
          [1, 2],
          [3, 4],
        ],
      },
    },
  ]);
});

test('GEOS SRIDs promote to field metadata and conflicting IDs stay visible', () => {
  const point = { type: 'Point', coordinates: [1, 2], srid: 3857 };
  const table = geometryTable([{ geometry: point }, { geometry: null }]);
  assert.deepEqual(geometryInfo(table).metadata, { crs: '3857', crs_type: 'srid' });
  assert.throws(
    () => geometryTable([{ geometry: point }, { geometry: { ...point, srid: 4326 } }]),
    /Mixed SRIDs/,
  );
  assert.throws(
    () => geometryTable([{ geometry: point }], { metadata: { crs: '4326', crs_type: 'srid' } }),
    /Conflicting SRID/,
  );
  const plain = geometryField('geom');
  assert.equal(Object.hasOwn(plain.metadata, extensionMetadata), false);
});

test('arbitrary extension metadata and attribute identity survive a batch conversion', () => {
  const f = geometryField('shape', { metadata: { vendor: 'x' } });
  const s = schema([field('id', 'int64'), { ...f, metadata: { ...f.metadata, owner: 'field' } }], {
    owner: 'table',
  });
  const t = tableFromArrays({ id: [3n], shape: [encodeWKB({ type: 'Point', coordinates: [1, 2] })] }, s);
  const native = transcode(t, { encoding: 'point' });
  assert.equal(native.schema.metadata.owner, 'table');
  assert.equal(native.schema.fields[1].metadata.owner, 'field');
  assert.equal(geometryInfo(native).metadata.vendor, 'x');
  assert.equal(native.getChild('id'), t.getChild('id'));
});

test('IPC projection keeps a selected geometry, exact attributes and coordinate metadata', () => {
  const a = geometryField('origin', { encoding: 'point', metadata });
  const b = geometryField('destination', { encoding: 'wkb' });
  const shape = { type: 'Point', coordinates: [15, 47] };
  const table = tableFromArrays(
    {
      id: [hi, -hi - 1n],
      origin: [{ x: 1, y: 2 }, null],
      destination: [encodeWKB(shape), null],
    },
    schema([field('id', 'int64', false), a, b]),
  );
  assert.throws(() => geometryInfo(table), /exactly one/);
  const wrapped = transcode(table, { column: 'origin', encoding: 'wkb' });
  assert.equal(wrapped.getChild('destination'), table.getChild('destination'));
  for (const format of ['stream', 'file']) {
    const bytes = tableToIPC(wrapped, format, { compression: 'lz4' });
    const projected = tableFromIPC(bytes, { columns: ['id', 'origin'] });
    assert.deepEqual(geometryInfo(projected).metadata, metadata);
    assert.deepEqual(geometryRows(projected), [
      { id: hi, origin: { type: 'Point', coordinates: [1, 2] } },
      { id: -hi - 1n, origin: null },
    ]);
    const other = tableFromIPC(bytes, { columns: ['destination'] });
    assert.deepEqual(geometryRows(other), [{ destination: shape }, { destination: null }]);
  }
});

test('WKB transcode honors explicit dimensions and keeps nulls and mixed rows', () => {
  const xy = { geometry: { type: 'Point', coordinates: [1, 2] } };
  const xyz = { geometry: { type: 'Point', coordinates: [1, 2, 3] } };
  const options = { encoding: 'wkb', dimensions: 'XYZ' };
  const native = geometryTable([xy], { encoding: 'point' });
  assert.throws(() => transcode(native, options), /Expected XYZ/);
  const mixed = geometryTable([xyz, xy]);
  assert.throws(() => transcode(mixed, options), /Expected XYZ/);
  assert.deepEqual(geometryRows(transcode(mixed, { encoding: 'wkb' })), [xyz, xy]);
  const points = geometryTable([xyz, { geometry: null }], { encoding: 'point', dimensions: 'XYZ' });
  assert.throws(() => transcode(points, { encoding: 'wkb', dimensions: 'XYM' }), /Expected XYM/);
  const output = transcode(points, options).getChild('geometry');
  const bytes = output.get(0);
  assert.equal(new DataView(bytes.buffer, bytes.byteOffset).getUint32(1, true), 1001);
  assert.equal(output.get(1), null);
});
