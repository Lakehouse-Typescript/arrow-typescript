import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

const output = new URL('../dist/', import.meta.url);
const source = new URL('../src/', import.meta.url);
const types = new URL('../types/', import.meta.url);

rmSync(output, { recursive: true, force: true });
mkdirSync(output);
for (const name of readdirSync(source).filter(name => name.endsWith('.ts'))) {
  const text = readFileSync(new URL(name, source), 'utf8');
  const js = stripTypeScriptTypes(text);
  writeFileSync(new URL(name.replace(/\.ts$/, '.js'), output), js);
}
for (const name of readdirSync(types).filter(name => name.endsWith('.d.ts'))) {
  copyFileSync(new URL(name, types), new URL(name, output));
}
