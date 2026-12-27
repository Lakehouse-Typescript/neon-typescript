import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { folder } from './helpers.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
function run(dir, ...args) {
  const result = spawnSync(process.execPath, [cli, '--dir', dir, ...args], {
    encoding: 'utf8',
    input: 'select 42 as answer',
  });
  if (result.status !== 0) throw new Error(result.stderr);
  return JSON.parse(result.stdout);
}

test('CLI persists state, compares schemas and restores a named point across processes', async (t) => {
  const path = await folder(t);
  const local = (...args) => run(path, ...args);
  assert.throws(() => local('branches'), /NOT_FOUND/);
  assert.equal(local('init').name, 'main');
  local(
    'sql',
    'main',
    "create table items(id int primary key, name text); insert into items values (1,'one')",
  );
  const first = local('snapshot', 'main', 'stable');
  const dev = local('branch', 'feature', '--at', '@stable');
  assert.equal(dev.parentVersion, first.version);
  local(
    'sql',
    'feature',
    'alter table items add price numeric(8,2); alter table items alter column name set not null; create view labels as select name from items',
  );
  const diff = local('diff', 'main', 'feature');
  assert.ok(diff.added.some((c) => c.name === '"public"."items"."price"' && c.definition === 'numeric(8,2)'));
  assert.ok(diff.added.some((c) => c.kind === 'view'));
  assert.equal(diff.changed[0].after.definition, 'text NOT NULL');
  assert.deepEqual(diff.removed, []);
  const updated = local('sql', 'main', 'update items set name=$1 returning name', '--params', '["two"]');
  assert.equal(updated[0].rows[0].name, 'two');
  assert.equal(local('sql', 'main', 'select name from items', '--at', '@stable')[0].rows[0].name, 'one');
  assert.throws(
    () => local('restore', 'main', '--at', '@stable', '--if-head', String(first.version)),
    /CONFLICT/,
  );
  assert.equal(local('restore', 'main', '--at', '@stable').sourceVersion, first.version);
  assert.equal(local('history', 'main', '--limit', '1')[0].kind, 'restore');
  assert.equal(local('sql', 'main', '-')[0].rows[0].answer, 42);
  const file = join(path, 'backup.gz');
  assert.equal(local('export', 'main', file).file, file);
  assert.throws(() => local('export', 'main', file), /EEXIST/);
  const other = join(path, 'another');
  run(other, 'import', file);
  assert.equal(run(other, 'sql', 'main', 'select name from items')[0].rows[0].name, 'one');
  assert.equal(local('verify').branches, 2);
  assert.throws(() => local('delete', 'main'), /PROTECTED/);
  assert.throws(() => local('restore', 'main'), /INVALID_ARGUMENT/);
  assert.throws(() => local('prune', '--before', '2025-01-02'), /INVALID_ARGUMENT/);
  assert.throws(() => local('delete', 'feature', '--at', '2'), /INVALID_ARGUMENT/);
  assert.throws(() => local('sql', 'main', 'select 1', '--params', '{}'), /INVALID_ARGUMENT/);
  assert.throws(() => local('sql', 'main', 'select 1/0'), /22012/);
});

test('CLI manages branch lifecycle, guarded restores, retention and precise values', async (t) => {
  const path = await folder(t);
  const local = (...args) => run(path, ...args);
  const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /restore BRANCH/);
  const base = local('init');
  // The same timestamp must still be in the future after all the CLI processes exit.
  const future = new Date(Date.now() + 86_400_000).toISOString();
  local('branch', 'test', '--expires', future, '--at', String(base.head));
  assert.equal(local('expire', 'test', 'never').expiresAt, null);
  assert.equal(local('expire', 'test', future).expiresAt, future);
  assert.deepEqual(local('sweep'), []);
  local('expire', 'test', 'never');
  assert.equal(local('rename', 'test', 'trial').name, 'trial');
  assert.equal(local('protect', 'trial').protected, true);
  assert.throws(() => local('reset', 'trial'), /PROTECTED/);
  assert.equal(local('unprotect', 'trial').protected, false);
  const fromMain = local('reset', 'trial');
  assert.equal(fromMain.sourceVersion, base.head);
  local('snapshot', 'trial', 'one', '--at', fromMain.createdAt);
  assert.equal(local('snapshots', 'trial')[0].version, fromMain.id);
  assert.equal(local('drop-snapshot', 'trial', 'one').removed, 'one');
  assert.equal(
    local('restore', 'trial', '--from', 'main', '--at', String(base.head)).sourceVersion,
    base.head,
  );
  assert.equal(local('detach', 'trial').parent, null);
  assert.equal(local('delete', 'trial').deleted, 'trial');
  assert.equal(local('prune', '--before', new Date().toISOString()).pagesRemoved, 0);
  assert.equal(local('stats').branches, 1);
  const value = local('sql', 'main', "select 9007199254740993::bigint n, decode('00ff','hex') b");
  assert.deepEqual(value[0].rows, [{ n: '9007199254740993', b: '\\x00ff' }]);
  assert.throws(() => local('unknown'), /Unknown command/);
  assert.throws(() => local('branch'), /Usage/);
  assert.throws(() => local('history', 'main', '--limit', '0'), /positive integer/);
  assert.throws(() => local('prune', '--before', future), /INVALID_ARGUMENT/);
  assert.throws(() => local('prune', '--before', '2026-02-30T00:00:00Z'), /INVALID_ARGUMENT/);
});

test(
  'CLI serves a snapshot with the configured password kept out of stdout',
  // Includes two process launches, database initialization and the first cold connection.
  { timeout: 60_000 },
  async (t) => {
    const path = await folder(t);
    const point = run(path, 'init').head;
    const { spawn } = await import('node:child_process');
    const { once } = await import('node:events');
    const { Client } = await import('pg');
    const password = 'test-local-only';
    const child = spawn(
      process.execPath,
      [cli, '--dir', path, 'serve', 'main', '--at', String(point), '--port', '0', '--read-only'],
      {
        stdio: ['ignore', 'pipe', 'inherit'],
        env: { ...process.env, NEON_LOCAL_PASSWORD: password },
      },
    );
    t.after(() => {
      if (child.exitCode === null) child.kill();
    });
    const exit = once(child, 'exit');
    const [line] = await once(child.stdout, 'data');
    const { url } = JSON.parse(line);
    assert.equal(new URL(url).password, '');
    const target = new URL(url);
    const client = new Client({
      host: target.hostname,
      port: Number(target.port),
      user: target.username,
      database: target.pathname.slice(1),
      password,
    });
    await client.connect();
    try {
      assert.equal((await client.query('select 41+1 as n')).rows[0].n, 42);
      await assert.rejects(client.query('create table scratch(id int)'), { code: '25006' });
    } finally {
      await client.end();
    }
    child.kill('SIGTERM');
    assert.deepEqual(await exit, [0, null]);
  },
);
