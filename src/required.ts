import { ChunkedVector } from './chunked.js';
import { DictionaryVector } from './dictionary.js';
import { runIndex } from './run-end.js';
import type { Field } from './schema.js';
import { containsUnion, needsUnionDictionary } from './union.js';
import type { Vector } from './vector.js';

type Check = (start: number, end: number) => void;

function missing(path: string): never {
  throw new TypeError('Null in required field ' + path);
}

// A physical child can contain padding under a null parent or an inactive union arm.
// Build checks only for branches with possible violations, then follow visible ranges.
function checkFor(pending: Array<() => void>, v: Vector, f: Field, path: string, required = !f.nullable, plain = false): Check | undefined {
  if (!v.length) return;
  if (typeof f.type === 'string' && (!required || !v.nullCount)) return;
  if (v instanceof ChunkedVector) {
    let offset = 0;
    const parts = v.chunks.flatMap(chunk => {
      const start = offset;
      offset += chunk.length;
      const check = checkFor(pending, chunk, f, path, required, plain);
      return check ? [{ start, end: offset, check }] : [];
    });
    if (!parts.length) return;
    return (start, end) => {
      let lo = 0, hi = parts.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (parts[mid]!.end <= start) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < parts.length && parts[i]!.start < end; i++) {
        const part = parts[i]!;
        part.check(Math.max(start, part.start) - part.start, Math.min(end, part.end) - part.start);
      }
    };
  }
  if (v instanceof DictionaryVector) {
    const check = checkFor(pending, v.dictionary, f, path, required, plain);
    const needsArm = plain && needsUnionDictionary(v);
    if (!check && !needsArm && !(required && v.indices.nullCount)) return;
    const seen = new Set<number>();
    return (start, end) => {
      for (let i = start; i < end; i++) {
        const value = v.indices.get(i);
        if (value === null) {
          if (needsArm) throw new TypeError('A null dictionary index needs a nullable union arm for plain IPC at ' + path);
          if (required) missing(path);
        } else if (check) {
          const code = Number(value);
          if (seen.has(code)) continue;
          seen.add(code);
          check(code, code + 1);
        }
      }
    };
  }
  const type = f.type;
  if (typeof type === 'object' && type.kind === 'runEndEncoded') {
    // One run can represent billions of rows. Its validity lives in the values child.
    const values = type.fields[1];
    const check = checkFor(pending, v.children[1]!, values, path, required || !values.nullable, plain);
    if (!check) return;
    const ends = v.children[0]!;
    return (start, end) => {
      if (start < end) check(runIndex(ends, v.offset + start), runIndex(ends, v.offset + end - 1) + 1);
    };
  }
  const children = childCheck(pending, v, f, path, plain);
  if (!v.nullCount) return children;
  if (!required && !children) return;
  return (start, end) => {
    if (required && start === 0 && end === v.length) missing(path);
    let first = start;
    for (let i = start; i < end; i++) {
      if (v.isValid(i)) continue;
      if (required) missing(path);
      if (first < i) children?.(first, i);
      first = i + 1;
    }
    if (first < end) children?.(first, end);
  };
}

function childCheck(pending: Array<() => void>, v: Vector, { type }: Field, path: string, plain: boolean): Check | undefined {
  if (typeof type !== 'object') return;
  const child = (f: Field, i: number) => checkFor(pending, v.children[i]!, f, path + '.' + f.name, !f.nullable, plain);
  if (type.kind === 'struct') {
    const checks = type.fields.map(child).filter(check => check !== undefined);
    if (!checks.length) return;
    return (start, end) => {
      for (const check of checks) check(v.offset + start, v.offset + end);
    };
  }
  if ('typeIds' in type) {
    const checks = type.fields.map(child);
    if (!checks.some(Boolean)) return;
    return (start, end) => {
      for (let i = start; i < end; i++) {
        const { child, row } = v.unionEntry(i);
        checks[child]?.(row, row + 1);
      }
    };
  }
  if ('child' in type) {
    const check = child(type.child, 0);
    if (!check) return;
    if (type.kind === 'listView' || type.kind === 'largeListView') {
      // Parent nulls and union arms can split visibility across many calls.
      // Merge the visible ranges in physical order before checking children.
      const ranges = new Map<number, number>();
      let left = 0, right = 0;
      const save = () => {
        if (right > left && right > (ranges.get(left) ?? 0)) ranges.set(left, right);
      };
      pending.push(() => {
        save();
        let end = 0;
        for (const first of [...ranges.keys()].sort((a, b) => a - b)) {
          const last = ranges.get(first)!;
          if (last > end) {
            check(Math.max(first, end), last);
            end = last;
          }
        }
      });
      return (start, end) => {
        for (let i = start; i < end; i++) {
          const { start: first, size } = v.listViewRange(i);
          if (!size) continue;
          // Packed or overlapping runs need only one entry regardless of row count.
          if (first > right || first + size < left) {
            save();
            left = first;
            right = first + size;
          } else {
            left = Math.min(left, first);
            right = Math.max(right, first + size);
          }
        }
      };
    }
    return (start, end) => {
      const first = v.valueOffset(start), last = v.valueOffset(end);
      if (first < last) check(first, last);
    };
  }
}

function validateVisible(column: Vector, field: Field, plain: boolean) {
  const pending: Array<() => void> = [];
  checkFor(pending, column, field, field.name, !field.nullable, plain)?.(0, column.length);
  // Child checks are constructed first, so drain parents before their children.
  while (pending.length) pending.pop()!();
}

export function validateRequired(column: Vector, field: Field): void {
  if (!field.nullable && column.nullCount) missing(field.name);
  validateVisible(column, field, false);
}

// Check before compaction, while a missing dictionary index can still be
// distinguished from padding under a null parent or inactive union arm.
export function validatePlainUnions(column: Vector): void {
  if (!containsUnion(column.type)) return;
  const root = { name: 'column', type: column.type, nullable: true, metadata: {} };
  validateVisible(column, root, true);
}
