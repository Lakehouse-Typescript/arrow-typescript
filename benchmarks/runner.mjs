import { measure } from './measure.mjs';
import { pathToFileURL } from 'node:url';
import * as current from 'arrow-typescript';

export { measure };
const load = path => import(pathToFileURL(path).href);
export const reference = await load(process.env.ARROW_JS);
export const engines = { current };
if (process.env.ARROW_BASELINE) engines.baseline = await load(process.env.ARROW_BASELINE);
engines.apache = reference;

export function compare(name, prepare, iterations) {
  const operations = Object.fromEntries(Object.entries(engines).map(([key, lib]) => [key, prepare(lib, key)]));
  measure(name, operations, iterations);
}
