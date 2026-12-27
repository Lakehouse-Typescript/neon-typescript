import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const dir = await mkdtemp(join(tmpdir(), 'neon-consumer-'));
const cwd = { cwd: dir };
try {
  const result = await run('npm', ['pack', '--silent', '--pack-destination', dir]);
  const tgz = result.stdout.trim().split('\n').at(-1);
  await writeFile(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  await run(
    'npm',
    ['install', '--no-fund', '--no-audit', '--ignore-scripts', join(dir, tgz), 'typescript', '@types/node'],
    cwd,
  );
  const source = await readFile(new URL('../test/api.mts', import.meta.url), 'utf8');
  await writeFile(join(dir, 'consumer.mts'), source);
  const bin = (name) => join(dir, 'node_modules', '.bin', name);
  await run(
    bin('tsc'),
    ['--target', 'es2024', '--types', 'node', '--module', 'nodenext', '--strict', '--noEmit', 'consumer.mts'],
    cwd,
  );
  const cli = async (...args) => JSON.parse((await run(bin('neon-local'), args, cwd)).stdout);
  assert.equal((await cli('init')).name, 'main');
  await cli('sql', 'main', 'create table t(id int); insert into t values(7)');
  await cli('branch', 'preview');
  assert.deepEqual((await cli('sql', 'preview', 'select * from t'))[0].rows, [{ id: 7 }]);
  const pkg = join(dir, 'node_modules', 'neon-typescript');
  const example = await run(process.execPath, [join(pkg, 'examples', 'orders.mjs')], cwd);
  assert.match(example.stdout, /Recovered total after a cold start 1000/);
  console.log('Installed ' + tgz + ' in a clean project and verified ESM, TypeScript, example and CLI.');
} finally {
  await rm(dir, { recursive: true, force: true });
}
