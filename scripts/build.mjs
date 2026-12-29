import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

const output = new URL('../dist/', import.meta.url);
const source = new URL('../src/', import.meta.url);
const types = new URL('../types/', import.meta.url);

function outputFile(name) {
  const file = new URL(name, output);
  mkdirSync(new URL('.', file), { recursive: true });
  return file;
}

rmSync(output, { recursive: true, force: true });
for (const name of readdirSync(source, { recursive: true }).filter(name => name.endsWith('.ts'))) {
  const text = readFileSync(new URL(name, source), 'utf8');
  const js = stripTypeScriptTypes(text);
  writeFileSync(outputFile(name.replace(/\.ts$/, '.js')), js);
}
for (const name of readdirSync(types, { recursive: true }).filter(name => name.endsWith('.d.ts'))) {
  copyFileSync(new URL(name, types), outputFile(name));
}
