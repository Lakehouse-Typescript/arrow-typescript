import {
  createIPCMessageReader, field, openIPCFile, openIPCFileAsync, openIPCRangeStream, openIPCStream,
  readIPCStream, recordBatchFromArrays, schema, tableFromArrays, tableFromIPC, tableFromRows, vectorFromArray,
  type Field, type IPCReadOptions, type RowOf, type Table,
} from 'arrow-typescript';

const physical = schema([field('amount', 'int64'), field('price', 'float64')]);
const batch = recordBatchFromArrays({ amount: [], price: [] }, physical);
const row: RowOf<typeof physical> = batch.get(0)!;
const amount: bigint | null = row.amount;
const sliced: number | null = batch.slice().toArray()[0]!.price;
// @ts-expect-error The schema uses bigint for int64 values.
const wrong: number = row.amount;
const inferred = tableFromArrays({ id: Int32Array.of(1), city: ['Paris'], value: vectorFromArray([2n], 'int64') });
const widened: Table = inferred;
const value: bigint | null = inferred.batches[0]!.get(0)!.value;
const selected = inferred.select(['city', 'id']).slice();
for (const item of selected) {
  const name: string | null = item.city;
  const id: number | null = item.id;
  // @ts-expect-error The projection left out this column.
  void item.value;
  void [name, id];
}
const rows = tableFromRows([{ id: 1n }, { title: 'news' }]).toArray();
const title: string | null = rows[0]!.title;
const identifier: bigint | null = rows[1]!.id;
const explicit: number | null = tableFromRows([], physical).get(0)!.price;

export function project(key: 'city' | 'value', choice: boolean, dynamic: string[]) {
  const mixed = inferred.select(['id', key]).get(0)!;
  const fixed: number | null = mixed.id;
  const candidate: string | null | undefined = mixed.city;
  // @ts-expect-error The dynamic name could select value instead of city.
  const certain: string | null = mixed.city;
  const either = inferred.select(choice ? ['city'] as const : ['value'] as const).toArray()[0]!;
  // @ts-expect-error Each tuple projects just one key.
  void either.city;
  // @ts-expect-error A dynamic array can be empty.
  const unsafe: number | null = inferred.select(dynamic).get(0)!.id;
  return { fixed, candidate };
}

export function dynamicColumns(input: Record<string, number[]>, name: `item_${number}`) {
  const column = tableFromArrays(input).get(0)!;
  // @ts-expect-error A dynamic record can have no such column.
  const missing: number | null = column.missing;
  const patterned = tableFromArrays({ [name]: [1] }).get(0)!;
  // @ts-expect-error The suffix is chosen at runtime.
  const absent: number | null = patterned.item_1;
  return [missing, absent];
}

export async function read(bytes: Uint8Array, options: IPCReadOptions) {
  const selection = { columns: ['id'] } as const;
  const file = openIPCFile(bytes, selection).readBatch(0);
  const remote = await (await openIPCFileAsync(bytes, selection)).readBatch(0);
  const table = tableFromIPC(bytes, selection);
  const message = createIPCMessageReader(selection).read(bytes, bytes);
  for (const projected of [file, remote, table, message!]) {
    const id: unknown = projected.get(0)!.id;
    // @ts-expect-error The IPC projection selects only id.
    void projected.get(0)!.other;
    // @ts-expect-error The IPC schema is supplied at runtime.
    const assumed: string = id;
  }
  for (const batches of [readIPCStream([bytes], selection), (await openIPCStream([bytes], selection)).batches,
    (await openIPCRangeStream(bytes, selection)).batches]) {
    for await (const next of batches) {
      // @ts-expect-error Each stream uses the same projection.
      void next.get(0)!.other;
    }
  }
  // @ts-expect-error A count projection has no columns.
  void tableFromIPC(bytes, { columns: [] }).get(0)!.id;
  return tableFromIPC(bytes, options).get(0)?.anyName;
}
void [amount, sliced, wrong, value, widened, title, identifier, explicit];

export function spreadColumns(names: string[], choices: ('city' | 'value')[], key: 'city' | 'value') {
  const prefix = inferred.select(['id', ...names]).get(0)!;
  const suffix = inferred.select([...names, 'id']).get(0)!;
  const both = inferred.select(['id', ...choices, 'city']).get(0)!;
  const first: number | null = prefix.id;
  const last: number | null = suffix.id;
  const ends: { id: number | null; city: string | null } = both;
  // @ts-expect-error The names array may be empty.
  const unselected: string | null = prefix.city;
  // @ts-expect-error An open middle contributes optional fields.
  const middle: bigint | null = both.value;
  // @ts-expect-error A suffix chosen at runtime names only one possible column.
  const chosen: string | null = inferred.select([...names, key]).get(0)!.city;
  return { first, last, ends };
}

export function spreadFields(fields: Field<'utf8', 'note'>[]) {
  const layout = schema([field('id', 'int64'), ...fields, field('amount', 'float64')]);
  const result = tableFromRows([], layout).get(0)!;
  const id: bigint | null = result.id;
  const amount: number | null = result.amount;
  const note: string | null | undefined = result.note;
  // @ts-expect-error The spread can contribute zero fields.
  const missing: string | null = result.note;
  // @ts-expect-error A whole schema chosen at runtime can also be empty.
  const dynamic: string | null = tableFromRows([], schema(fields)).get(0)!.note;
  return { id, amount, note };
}

export async function inlineIPCColumns(bytes: Uint8Array, extra: readonly 'item'[]) {
  const table = tableFromIPC(bytes, { columns: [...extra, 'id'] });
  const row = table.get(0)!;
  const fixed: { id: unknown } = row;
  // @ts-expect-error The list may supply zero item columns.
  const optional: { item: unknown } = row;
  // @ts-expect-error A literal projection excludes unrelated keys.
  void row.other;
  const file = openIPCFile(bytes, { columns: ['id', ...extra] }).readBatch(0);
  const remote = await (await openIPCFileAsync(bytes, { columns: [...extra, 'id'] })).readBatch(0);
  const message = createIPCMessageReader({ columns: [...extra, 'id'] }).read(bytes, bytes)!;
  for (const projected of [file, remote, message]) {
    const required: { id: unknown } = projected.get(0)!;
    // @ts-expect-error File and message readers preserve the inline column tuple.
    void projected.get(0)!.other;
    void required;
  }
  for (const batches of [
    readIPCStream([bytes], { columns: ['id', ...extra] }),
    (await openIPCStream([bytes], { columns: [...extra, 'id'] })).batches,
    (await openIPCRangeStream(bytes, { columns: [...extra, 'id'] })).batches,
  ]) {
    for await (const batch of batches) {
      const required: { id: unknown } = batch.get(0)!;
      // @ts-expect-error Stream readers preserve the inline column tuple.
      void batch.get(0)!.other;
      void required;
    }
  }
  return fixed;
}
