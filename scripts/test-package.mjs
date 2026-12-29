import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'arrow-package-'));
const project = join(root, 'project');
const consumer = join(root, 'consumer');
const env = { ...process.env, npm_config_cache: join(root, 'empty-cache'), npm_config_offline: 'true', NODE_PATH: '' };
function npm(cwd, ...args) {
  const opts = { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] };
  return execFileSync(process.execPath, [process.env.npm_execpath, ...args], opts).trim();
}

try {
  mkdirSync(project);
  mkdirSync(consumer);
  for (const entry of ['package.json', 'package-lock.json', 'src', 'scripts', 'types', 'test', 'LICENSE', 'README.md', 'FEATURES.md', 'GUIDE.md']) {
    cpSync(entry, join(project, entry), { recursive: true });
  }
  const lock = JSON.parse(readFileSync(join(project, 'package-lock.json')));
  for (const [name, pkg] of Object.entries(lock.packages)) {
    if (name) assert.equal(pkg.dev, true, name);
  }
  npm(project, 'ci', '--omit=dev', '--no-audit', '--no-fund');
  const runtime = JSON.parse(npm(project, 'ls', '--omit=dev', '--json'));
  assert.deepEqual(Object.keys(runtime.dependencies ?? {}), []);
  console.log(npm(project, 'test').split('\n').slice(-8).join('\n'));
  const result = JSON.parse(npm(project, 'pack', '--json'))[0];
  assert.ok(result.files.every(f => /^(dist\/.*\.(js|d\.ts)|package\.json|README\.md|FEATURES\.md|GUIDE\.md|LICENSE)$/.test(f.path)));
  for (const name of ['README.md', 'FEATURES.md', 'GUIDE.md']) assert.ok(result.files.some(f => f.path === name), name);
  writeFileSync(join(consumer, 'package.json'), '{"private":true,"type":"module"}');
  npm(consumer, 'install', '--ignore-scripts', '--no-audit', '--no-fund', join(project, result.filename));
  const installed = join(consumer, 'node_modules', 'arrow-typescript');
  const manifest = JSON.parse(readFileSync(join(installed, 'package.json')));
  for (const name of ['dependencies', 'peerDependencies', 'optionalDependencies', 'bundledDependencies']) {
    assert.deepEqual(Object.keys(manifest[name] ?? {}), []);
  }
  const tree = JSON.parse(readFileSync(join(consumer, 'package-lock.json')));
  assert.deepEqual(Object.keys(tree.packages), ['', 'node_modules/arrow-typescript']);
  for (const entry of ['.', './geo']) {
    for (const target of Object.values(manifest.exports[entry])) assert.ok(existsSync(join(installed, target)));
  }
  const readme = readFileSync(join(installed, 'README.md'), 'utf8');
  const examples = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)];
  assert.ok(examples.length);
  for (const [, source] of examples) {
    writeFileSync(join(consumer, 'example.mts'), source);
    execFileSync(process.execPath, ['--experimental-strip-types', 'example.mts'], { cwd: consumer, env });
  }
  console.log('Offline build, dependency graph, tarball, clean install and README examples passed.');
} finally {
  rmSync(root, { recursive: true, force: true });
}
