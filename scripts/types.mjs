import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// Keep the public declaration graph available to builds on Node alone.
// Compiler versions differ in their quote style for inferred literal types.
const declaration = path => readFileSync(path, 'utf8').replace(/"([a-zA-Z0-9]+)"/g, "'$1'").replaceAll('\r\n', '\n');
const temp = mkdtempSync(join(tmpdir(), 'arrow-types-'));
try {
  execFileSync(process.env.TSC ?? 'tsc', ['-p', 'tsconfig.json', '--emitDeclarationOnly', '--outDir', temp], { stdio: 'inherit' });
  for (const name of ['index', 'schema', 'vector', 'vector-input', 'table', 'ipc-read', 'ipc-write', 'ipc-options', 'error-catalog', 'chunked', 'deferred', 'dictionary',
    'geo/index', 'geo/model', 'geo/extension', 'geo/table', 'geo/wkb']) {
    const file = name + '.d.ts';
    const generated = join(temp, file);
    const target = join('types', file);
    if (process.argv.includes('--write')) {
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(generated, target);
    } else if (declaration(generated) !== declaration(target)) {
      throw new Error(file + ' differs from compiler output. Run npm run types:update.');
    }
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
