import type { DataType } from './schema.js';
import type { Vector } from './vector.js';

// A null parent or inactive sparse child still needs a physical tag. Keep
// its padding distinct from a null supplied for an active required field.
export const maskedUnionNull = Symbol('masked union null');

export function maskedValue(type: DataType): unknown {
  if (typeof type === 'object' && type.kind === 'runEndEncoded') return maskedValue(type.fields[1].type);
  if (typeof type !== 'object' || !('typeIds' in type)) return null;
  if (!type.fields.length) throw new TypeError('Cannot fill an empty union');
  // A null dictionary index also uses this path when expanded into a union.
  const index = Math.max(0, type.fields.findIndex(f => f.nullable));
  return { typeId: type.typeIds[index], value: maskedValue(type.fields[index]!.type) ?? maskedUnionNull };
}

export function containsUnion(type: DataType): boolean {
  if (typeof type !== 'object') return false;
  if ('typeIds' in type) return true;
  if ('child' in type) return containsUnion(type.child.type);
  return 'fields' in type && type.fields.some(f => containsUnion(f.type));
}

// A union has no validity bitmap. With only required arms, missing rows
// need a nullable dictionary index to keep the schema intact.
export function needsUnionDictionary(column: Vector) {
  const type = column.type;
  return column.nullCount > 0 && typeof type === 'object' && 'typeIds' in type &&
    type.fields.every(f => !f.nullable);
}

// Arrow union tags are signed bytes in the range 0 to 127. A schema may
// assign them in any order, independently of the position of each child.
export function unionChildById(typeIds: readonly number[]) {
  const byId = new Int8Array(128).fill(-1);
  typeIds.forEach((id, child) => { byId[id] = child; });
  return byId;
}

// Inspect externally supplied tags and offsets once. A dense union can be
// a view of larger children even when its own buffers start at row zero.
export function unionLayout(
  typeIds: readonly number[], length: number, buffers: readonly Uint8Array[], children: readonly Vector[],
): 'packed' | 'view' | 'invalid' {
  const byId = unionChildById(typeIds);
  const ids = buffers[0]!, bytes = buffers[1];
  if (!bytes) {
    // Sparse child lengths are checked against the parent by the caller.
    for (let i = 0; i < length; i++) {
      const id = ids[i]!;
      if (id >= byId.length || byId[id]! < 0) return 'invalid';
    }
    return 'packed';
  }
  const offsets = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const counts = new Int32Array(children.length);
  let packed = true;
  for (let i = 0; i < length; i++) {
    const child = byId[ids[i]!]!;
    const values = children[child];
    const pos = offsets.getInt32(i * 4, true);
    if (!values || pos < 0 || pos >= values.length) return 'invalid';
    if (pos !== counts[child]) packed = false;
    counts[child]!++;
  }
  return packed && children.every((child, i) => child.length === counts[i]) ? 'packed' : 'view';
}
