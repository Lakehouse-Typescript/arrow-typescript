import type { DataType } from './schema.js';
import type { Vector } from './vector.js';

type RunEndEncoded = Extract<DataType, { kind: 'runEndEncoded' }>;

export function checkRunLength(type: RunEndEncoded, length: number) {
  if (type.fields[0].type === 'int16' && length > 32767) throw new RangeError('Arrow run end exceeds int16');
}

export function validateRuns(type: RunEndEncoded, length: number, ends: Vector, values: Vector) {
  checkRunLength(type, length);
  if (ends.nullCount || ends.length !== values.length || ends.length > length) {
    throw new RangeError('Invalid Arrow run-end children');
  }
  let previous = 0;
  for (let i = 0; i < ends.length; i++) {
    const end = Number(ends.get(i));
    if (end <= previous || end > length) throw new RangeError('Invalid Arrow run end');
    previous = end;
  }
  if (previous !== length) throw new RangeError('Arrow runs do not cover the column');
}

// End positions are exclusive. Each lookup works on physical runs only.
export function runIndex(ends: Vector, index: number) {
  let lo = 0, hi = ends.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (Number(ends.get(mid)) <= index) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function buildRuns(type: RunEndEncoded, values: ArrayLike<unknown>) {
  checkRunLength(type, values.length);
  const ends: (number | bigint)[] = [], runs: unknown[] = [];
  const large = type.fields[0].type === 'int64';
  for (let i = 0; i < values.length; i++) {
    const value = values[i] ?? null;
    if (value === null && !type.fields[1].nullable) throw new TypeError('Null in required run value');
    if (!i || !Object.is(value, runs[runs.length - 1])) runs.push(value);
    ends[runs.length - 1] = large ? BigInt(i + 1) : i + 1;
  }
  return { ends, runs };
}

export function combineRuns(type: RunEndEncoded, parts: readonly Vector[], length: number) {
  checkRunLength(type, length);
  const ends: (number | bigint)[] = [], runs: Vector[] = [];
  const large = type.fields[0].type === 'int64';
  let base = 0;
  for (const part of parts) {
    if (!part.length) continue;
    const source = part.children[0]!;
    const first = runIndex(source, part.offset);
    const last = runIndex(source, part.offset + part.length - 1);
    for (let i = first; i <= last; i++) {
      const end = base + Math.min(part.length, Number(source.get(i)) - part.offset);
      ends.push(large ? BigInt(end) : end);
    }
    runs.push(part.children[1]!.slice(first, last + 1));
    base += part.length;
  }
  return { ends, runs };
}
