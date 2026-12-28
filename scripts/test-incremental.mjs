import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Exercise a local driver build without changing this checkout's installed packages.
const driver = resolve(process.argv[2] ?? '../postgres-database');
const dir = await mkdtemp(join(tmpdir(), 'neon-incremental-'));
const run = (...args) => execFileSync(process.execPath, args, { cwd: dir, stdio: 'inherit' });
try {
  for (const file of ['dist', 'test', 'package.json', 'scripts/benchmark.mjs']) {
    await cp(file, join(dir, file), { recursive: true });
  }
  await mkdir(join(dir, 'node_modules'));
  for (const [name, source] of [
    ['postgres-database', driver],
    ['pg', resolve('node_modules/pg')],
  ]) {
    await symlink(source, join(dir, 'node_modules', name), 'junction');
  }
  run(
    '--input-type=module',
    '-e',
    "import { Postgres } from 'postgres-database'; if (!Postgres.prototype.saveIncremental) throw Error('Build the incremental driver first')",
  );
  const tests = (await readdir('test')).filter((f) => f.endsWith('.test.mjs')).map((f) => join('test', f));
  run('--test', '--test-concurrency=2', ...tests);
  run('scripts/benchmark.mjs', '10000', '10');
} finally {
  await rm(dir, { recursive: true, force: true });
}
