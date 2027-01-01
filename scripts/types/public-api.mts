import {
  defaultIPCReadLimits, field, isIPCReadLimitError, schema, struct, readIPCStream, vectorFromArray,
  type Field, type IPCReadLimit, type IPCStreamInput,
} from 'arrow-typescript';

const { fields } = schema([field('amount', 'int64'), field('price', 'float64')]);
export const name: 'price' = fields[1].name;
export const kind: 'int64' = fields[0].type;
export const child: 'amount' = struct(fields).fields[0].name;
// @ts-expect-error The tuple preserves the order of the columns.
export const swapped: 'price' = fields[0].name;

export function read(input: IPCStreamInput) {
  return readIPCStream(input, { signal: new AbortController().signal, requireEndMarker: true });
}

const nested = struct([field('item', struct(fields)), field('active', 'bool')]);
const value = vectorFromArray([], nested).get(0);
if (value?.item) {
  const amount: bigint | null = value.item.amount;
  const price: number | null = value.item.price;
  const active: boolean | null = value.active;
  // @ts-expect-error Only the fields of the nested struct are present.
  void value.item.active;
  void [amount, price, active];
}

export function readDynamic(columns: Field[]) {
  const value = vectorFromArray([], struct(columns)).get(0);
  return value?.dynamic;
}

export function selected(key: 'id' | 'other', flag: boolean) {
  const shape = struct([field('label', 'utf8'), field(key, 'int32')]);
  const row = vectorFromArray([], shape).get(0)!;
  const label: string | null = row.label;
  const maybeId: number | null | undefined = row.id;
  // @ts-expect-error The selected key may be other.
  const id: number | null = row.id;
  const columns = flag ? [field('id', 'int64')] as const : [field('other', 'bool')] as const;
  const choice = vectorFromArray([], struct(columns)).get(0)!;
  // @ts-expect-error Each tuple selects just one field.
  const both: { id: unknown; other: unknown } = choice;
  return { label, maybeId, id, both };
}

export function patterned(key: `item_${number}`) {
  const shape = struct([field(key, 'int32')]);
  const row = vectorFromArray([], shape).get(0)!;
  // @ts-expect-error The suffix is chosen at runtime.
  const item: number | null = row.item_1;
  return item;
}

export function limitDetails(error: unknown) {
  if (isIPCReadLimitError(error, 'maxDecodedBytes', 'maxBodyBytes')) {
    const resource: 'maxDecodedBytes' | 'maxBodyBytes' = error.resource;
    const key: 'maxDecodedBytes' | 'maxBodyBytes' = error.limitName;
    const unit: 'bytes' = error.unit;
    const defaults: number = defaultIPCReadLimits[resource];
    return { resource, key, unit, defaults, actual: error.actual };
  }
  // @ts-expect-error Only known option keys can select a read limit.
  const key: IPCReadLimit = 'maxDecodeBytes';
  // @ts-expect-error Default limits are immutable.
  defaultIPCReadLimits.maxMetadataBytes = 1;
  return key;
}
