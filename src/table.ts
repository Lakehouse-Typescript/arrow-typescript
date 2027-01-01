import { validateRequired } from './required.js';
import { ChunkedVector } from './chunked.js';
import { checkMetadata, equal, field, schema, type DataType, type FixedColumns, type Metadata, type Schema, type ValueOf } from './schema.js';
import { isRow, property, sliceBounds, Vector, vectorFromArray, type InferredType, type Values } from './vector.js';

export type Row = Record<string, unknown>;
export type Columns = Readonly<Record<string, Values | Vector>>;

/** Row values of a concrete Arrow schema, including nullable columns. */
export type RowOf<S extends Schema> = ValueOf<{ kind: 'struct'; fields: S['fields'] }>;

type ColumnValue<C> = C extends Vector<infer T> ? ValueOf<T> | null :
  C extends Values ? DataType extends InferredType<C> ? unknown : ValueOf<InferredType<C>> | null : unknown;
type RequiredKeys<T> = {
  [K in keyof T]-?: Record<never, never> extends Pick<T, K> ? never : K
}[keyof T];
type WithKeys<T, K> = keyof T extends K ? T : Pick<T, keyof T & K> & Partial<T>;
type ArrayRow<C extends Columns> = C extends unknown ? WithKeys<{
  -readonly [K in keyof C as K extends string | number ? `${K}` : never]: ColumnValue<C[K]>
}, `${RequiredKeys<C> & (string | number)}`> : never;

type RowKeys<R> = R extends unknown ? keyof R & string : never;
type Cell<R, K> = R extends unknown ? K extends keyof R ? R[K] : null : never;
type TupleKeys<Rows extends readonly Row[]> = number extends Rows['length'] ? never : {
  [I in keyof Rows]: RequiredKeys<Rows[I]>
}[number];
type RowsValue<Rows extends readonly Row[]> = Rows extends unknown ? WithKeys<{
  [K in RowKeys<Rows[number]>]: ColumnValue<readonly Cell<Rows[number], K>[]>
}, TupleKeys<Rows>> : never;

/** A tuple selects its fixed keys. Each name chosen at runtime may be absent. */
export type ProjectedRow<R extends Row, Names extends readonly string[]> =
  R extends unknown ? Names extends unknown ?
    Pick<R, keyof R & FixedColumns<Names>> & Partial<Pick<R, keyof R & Names[number]>>
  : never : never;

function checkLength(length: number): void {
  if (!Number.isSafeInteger(length) || length < 0 || length > 0x7fffffff) throw new RangeError('Invalid record batch length');
}

function indices(s: Schema, names: readonly string[]): number[] {
  return names.map(name => {
    const i = s.fields.findIndex(f => f.name === name);
    if (i < 0) throw new RangeError('Unknown column: ' + name);
    return i;
  });
}

function selectSchema(s: Schema, positions: readonly number[]) {
  return schema(positions.map(i => s.fields[i]!), s.metadata);
}

function project(batch: RecordBatch, selected: Schema, positions: readonly number[]) {
  return new RecordBatch(selected, positions.map(i => batch.columns[i]!), batch.numRows, batch.metadata);
}

// Empty batches can have equal end offsets. The first strictly greater end
// locates the batch containing the requested row.
function batchAt(ends: readonly number[], index: number) {
  let lo = 0, hi = ends.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (index < ends[mid]!) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

export class RecordBatch<R extends Row = Row> implements Iterable<R> {
  readonly numCols: number;
  readonly schema: Schema;
  readonly columns: readonly Vector[];
  readonly numRows: number;
  readonly metadata: Metadata;

  constructor(schema: Schema, columns: readonly Vector[], numRows = columns[0]?.length ?? 0, metadata: Metadata = {}) {
    checkLength(numRows);
    this.schema = schema;
    this.numRows = numRows;
    this.metadata = metadata;
    checkMetadata(metadata);
    this.columns = columns.slice();
    this.numCols = schema.fields.length;
    if (columns.length !== this.numCols) throw new TypeError('Column count does not match schema');
    columns.forEach((column, i) => {
      const f = schema.fields[i]!;
      if (!equal(column.type, f.type)) throw new TypeError('Type mismatch for ' + f.name);
      if (column.length !== numRows) throw new RangeError('Column length mismatch for ' + f.name);
      validateRequired(column, f);
    });
  }

  getChild(name: string): Vector | null {
    return this.getChildAt(this.schema.fields.findIndex(f => f.name === name));
  }
  getChildAt(index: number): Vector | null {
    return this.columns[index] ?? null;
  }
  get(index: number): R | null {
    if (!Number.isInteger(index) || index < 0 || index >= this.numRows) return null;
    const row: Row = {};
    for (let i = 0; i < this.numCols; ++i) {
      const name = this.schema.fields[i]!.name;
      const value = this.columns[i]!.get(index);
      if (name === '__proto__') Object.defineProperty(row, name, { value, enumerable: true, writable: true, configurable: true });
      else row[name] = value;
    }
    return row as R;
  }
  select<const Names extends readonly string[]>(names: Names): RecordBatch<ProjectedRow<R, Names>>;
  select(names: readonly string[]): RecordBatch {
    const positions = indices(this.schema, names);
    return project(this, selectSchema(this.schema, positions), positions);
  }
  slice(start = 0, end = this.numRows): RecordBatch<R> {
    const [first, last] = sliceBounds(this.numRows, start, end);
    return new RecordBatch(this.schema, this.columns.map(v => v.slice(first, last)), last - first, this.metadata);
  }
  *[Symbol.iterator](): IterableIterator<R> {
    for (let i = 0; i < this.numRows; ++i) yield this.get(i)!;
  }
  toArray(): R[] { return Array.from(this); }
}

export function recordBatchFromArrays<S extends Schema>(input: Columns, expected: S): RecordBatch<RowOf<S>>;
export function recordBatchFromArrays<C extends Columns>(input: C, expected?: undefined): RecordBatch<ArrayRow<C>>;
export function recordBatchFromArrays(input: Columns, expected?: Schema): RecordBatch;
export function recordBatchFromArrays(input: Columns, expected?: Schema): RecordBatch {
  const names = expected?.fields.map(f => f.name) ?? Object.keys(input);
  if (names.length !== Object.keys(input).length) throw new TypeError('Columns do not match schema');
  const columns = names.map((name, i) => {
    if (!Object.hasOwn(input, name)) throw new TypeError('Missing column: ' + name);
    const values = input[name]!;
    if (values instanceof Vector) return values;
    return expected ? vectorFromArray(values, expected.fields[i]!.type) : vectorFromArray(values);
  });
  const s = expected ?? schema(names.map((name, i) => field(name, columns[i]!.type)));
  return new RecordBatch(s, columns);
}

export class Table<R extends Row = Row> implements Iterable<R> {
  readonly numRows: number;
  readonly numCols: number;
  private readonly ends: number[] = [];
  private readonly columnViews: Vector[] = [];

  readonly schema: Schema;
  readonly batches: readonly RecordBatch<R>[];
  readonly fileMetadata: Metadata;

  constructor(schema: Schema, batches: readonly RecordBatch<R>[], fileMetadata: Metadata = {}) {
    this.schema = schema;
    this.fileMetadata = fileMetadata;
    checkMetadata(fileMetadata);
    this.batches = batches.slice();
    let rows = 0;
    for (const batch of batches) {
      if (!equal(schema, batch.schema)) throw new TypeError('Record batch schema mismatch');
      rows += batch.numRows;
      if (!Number.isSafeInteger(rows)) throw new RangeError('Table length exceeds safe integer range');
      this.ends.push(rows);
    }
    this.numRows = rows;
    this.numCols = schema.fields.length;
  }

  get(index: number): R | null {
    if (!Number.isInteger(index) || index < 0 || index >= this.numRows) return null;
    const i = batchAt(this.ends, index);
    return this.batches[i]!.get(index - (this.ends[i - 1] ?? 0));
  }
  getChild(name: string): Vector | null {
    return this.getChildAt(this.schema.fields.findIndex(f => f.name === name));
  }
  getChildAt(i: number): Vector | null {
    if (!Number.isInteger(i) || i < 0 || i >= this.numCols) return null;
    if (this.batches.length === 1) return this.batches[0]!.columns[i]!;
    return this.columnViews[i] ??= new ChunkedVector(this.schema.fields[i]!.type, this.batches.map(b => b.columns[i]!));
  }
  select<const Names extends readonly string[]>(names: Names): Table<ProjectedRow<R, Names>>;
  select(names: readonly string[]): Table {
    const positions = indices(this.schema, names);
    const selected = selectSchema(this.schema, positions);
    return new Table(selected, this.batches.map(b => project(b, selected, positions)), this.fileMetadata);
  }
  slice(start = 0, end = this.numRows): Table<R> {
    const [first, last] = sliceBounds(this.numRows, start, end);
    const batches: RecordBatch<R>[] = [];
    if (first === last) return new Table(this.schema, batches, this.fileMetadata);
    for (let i = batchAt(this.ends, first); i < this.batches.length; i++) {
      const base = this.ends[i - 1] ?? 0;
      if (base >= last) break;
      const batch = this.batches[i]!;
      if (!batch.numRows) continue;
      batches.push(first <= base && last >= this.ends[i]! ? batch : batch.slice(Math.max(0, first - base), last - base));
    }
    return new Table(this.schema, batches, this.fileMetadata);
  }
  concat(...others: Table[]): Table<R>;
  concat(...others: Table[]): Table {
    for (const other of others) if (!equal(this.schema, other.schema)) throw new TypeError('Table schema mismatch');
    return new Table(this.schema, [...this.batches, ...others.flatMap(t => t.batches)], this.fileMetadata);
  }
  *[Symbol.iterator](): IterableIterator<R> {
    for (const batch of this.batches) yield* batch;
  }
  toArray(): R[] { return Array.from(this); }
}

export function tableFromArrays<S extends Schema>(input: Columns, expected: S): Table<RowOf<S>>;
export function tableFromArrays<C extends Columns>(input: C, expected?: undefined): Table<ArrayRow<C>>;
export function tableFromArrays(input: Columns, expected?: Schema): Table;
export function tableFromArrays(input: Columns, expected?: Schema): Table {
  const batch = recordBatchFromArrays(input, expected);
  return new Table(batch.schema, [batch]);
}

export function tableFromRows<S extends Schema>(rows: readonly Row[], expected: S): Table<RowOf<S>>;
export function tableFromRows<const Rows extends readonly Row[]>(rows: Rows, expected?: undefined): Table<RowsValue<Rows>>;
export function tableFromRows(rows: readonly Row[], expected?: Schema): Table;
export function tableFromRows(rows: readonly Row[], expected?: Schema): Table {
  if (!rows.every(isRow)) throw new TypeError('Expected an array of row objects');
  const keys = new Set<string>();
  if (!expected) for (const row of rows) for (const key of Object.keys(row)) keys.add(key);
  const names = expected?.fields.map(f => f.name) ?? [...keys];
  if (!names.length) {
    const s = expected ?? schema([]);
    return new Table(s, [new RecordBatch(s, [], rows.length)]);
  }
  // Reuse one scratch column for scalar data. Like Array.map, capture the
  // length per column and check each row again after earlier getters run.
  const values = new Array<unknown>(rows.length);
  const columns = names.map((name, i) => {
    const length = rows.length;
    values.length = length;
    let references = false;
    for (let j = 0; j < length; j++) {
      const value = j in rows ? property(rows[j], name) : null;
      values[j] = value;
      if (value !== null && typeof value === 'object') references = true;
    }
    // Later getters can mutate an earlier list, struct or byte buffer.
    if (references) return [name, values.slice()] as const;
    const vector = expected ? vectorFromArray(values, expected.fields[i]!.type) : vectorFromArray(values);
    return [name, vector] as const;
  });
  return tableFromArrays(Object.fromEntries(columns), expected);
}
