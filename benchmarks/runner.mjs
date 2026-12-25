import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import * as current from 'arrow-typescript';

const load = path => import(pathToFileURL(path).href);
export const reference = await load(process.env.ARROW_JS);
export const engines = { current };
if (process.env.ARROW_BASELINE) engines.baseline = await load(process.env.ARROW_BASELINE);
engines.apache = reference;
const runs = Number(process.env.RUNS || 11);
if (!Number.isInteger(runs) || runs < 3) throw new RangeError('Use at least three measured runs');

// Rotate which implementation goes first. Only compare equivalent, verified results.
export function measure(name, operations, iterations = 1) {
  const entries = Object.entries(operations);
  const expected = entries[0][1]();
  const samples = Object.fromEntries(entries.map(([key]) => [key, []]));
  for (let round = -4; round < runs; ++round) {
    entries.push(entries.shift());
    for (const [key, operation] of entries) {
      const start = performance.now();
      let result = 0;
      for (let i = 0; i < iterations; i++) result += operation();
      const ms = (performance.now() - start) / iterations;
      assert.equal(result, expected * iterations, name + ': ' + key);
      if (round >= 0) samples[key].push(ms);
    }
  }
  const timings = Object.fromEntries(Object.entries(samples).map(([key, values]) => {
    values.sort((a, b) => a - b);
    return [key, { medianMs: values[Math.floor(runs / 2)], p95Ms: values[Math.ceil(0.95 * runs) - 1] }];
  }));
  console.log(JSON.stringify({ name, runs, iterations, timings }));
}

export function compare(name, prepare, iterations) {
  const operations = Object.fromEntries(Object.entries(engines).map(([key, lib]) => [key, prepare(lib, key)]));
  measure(name, operations, iterations);
}
