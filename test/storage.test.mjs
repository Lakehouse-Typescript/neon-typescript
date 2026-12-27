import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Postgres } from 'postgres-database';
import { Neon } from 'neon-typescript';
import { folder, project, rows, code } from './helpers.mjs';

test('two project handles detect a lost update and refresh an idle compute', async (t) => {
  const path = await folder(t);
  const a = await project(t, path);
  const b = await project(t, path);
  await a.main.exec('CREATE TABLE counter(n int); INSERT INTO counter VALUES (0)');
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const race = a.main.transaction(async (tx) => {
    await tx.query('UPDATE counter SET n=n+100');
    entered.resolve();
    await gate.promise;
  });
  await entered.promise;
  await b.main.query('UPDATE counter SET n=n+1');
  gate.resolve();
  await assert.rejects(race, code('CONFLICT'));
  assert.deepEqual(await rows(a.main, 'select * from counter'), [{ n: 1 }]);
  await a.main.query('update counter set n=n+1');
  assert.deepEqual(await rows(b.main, 'select * from counter'), [{ n: 2 }]);
  assert.deepEqual(a.stats(), b.verify());
});

test('pinned versions, child images and the recovery window survive pruning and reopening', async (t) => {
  const path = await folder(t);
  const db = await project(t, path);
  const b = db.main;
  await b.exec('create table items(id int); insert into items values (1)');
  const first = await b.snapshot('keep');
  await b.query('update items set id=2');
  const removed = b.head;
  const child = await b.fork('child');
  await b.query('update items set id=3');
  const baseline = b.head;
  await delay(4);
  const cutoff = new Date();
  await delay(4);
  await b.query('update items set id=4');
  const current = b.head;
  await b.protect();
  assert.equal(db.prune(cutoff).versionsRemoved, 0);
  await b.protect(false);
  const pruned = db.prune(cutoff);
  assert.equal(pruned.versionsRemoved, 2);
  assert.ok(pruned.pagesRemoved > 0);
  assert.ok(pruned.bytesReclaimed > 0);
  assert.equal(b.resolve(cutoff).id, baseline);
  assert.equal(b.resolve({ snapshot: 'keep' }).id, first.version);
  assert.throws(() => b.resolve(removed), code('HISTORY_UNAVAILABLE'));
  assert.throws(() => b.resolve(new Date(cutoff.getTime() - 1)), code('HISTORY_UNAVAILABLE'));
  assert.equal(b.head, current);
  await db.close();
  const reopened = await project(t, path);
  assert.deepEqual(await rows(reopened.main, 'select * from items'), [{ id: 4 }]);
  assert.deepEqual(await rows(reopened.branch('child'), 'select * from items'), [{ id: 2 }]);
  assert.equal(child.state, 'suspended');
  assert.deepEqual((await reopened.main.queryAt({ snapshot: 'keep' }, 'select * from items')).rows, [
    { id: 1 },
  ]);
  await reopened.main.dropSnapshot('keep');
  assert.equal(reopened.prune(cutoff).versionsRemoved, 1);
  await reopened.deleteBranch('child');
  assert.ok(reopened.prune().imagesRemoved > 0);
  assert.deepEqual(reopened.verify(), reopened.stats());
});

test('a portable point opens in postgres-database and in a fresh durable project', async (t) => {
  const b = (await project(t)).main;
  await b.exec(
    "CREATE TABLE payloads(a bigint, b bytea); INSERT INTO payloads VALUES(9007199254740993,'\\x00ff')",
  );
  const point = b.head;
  await b.exec('TRUNCATE payloads');
  const bytes = await b.export(point);
  const engine = await Postgres.open('memory://', { load: bytes });
  try {
    const [row] = await rows(engine, 'select * from payloads');
    assert.equal(row.a, 9007199254740993n);
    assert.deepEqual([...row.b], [0, 255]);
  } finally {
    await engine.close();
  }
  const path = await folder(t);
  const imported = await project(t, path, { load: bytes, idleTimeoutMs: 0 });
  assert.equal(imported.main.resolve().kind, 'import');
  assert.deepEqual(await rows(imported.main, 'select a from payloads'), [{ a: 9007199254740993n }]);
  assert.equal(imported.main.state, 'suspended');
  await assert.rejects(Neon.open(path, { load: bytes }), code('EXISTS'));
  await assert.rejects(Neon.open('memory://', { load: new Uint8Array([1, 2]) }));
  await assert.rejects(Neon.open('memory://', { idleTimeoutMs: -1 }), code('INVALID_ARGUMENT'));
});

test('failed storage publication cannot leak committed in-memory rows', async (t) => {
  const path = await folder(t);
  const db = await project(t, path);
  const b = db.main;
  await b.query('create table t(n int)');
  const head = b.head;
  const before = db.stats();
  const disk = new DatabaseSync(join(path, 'neon.sqlite'));
  try {
    disk.exec(
      "create trigger fail before update of head on branches begin select raise(abort,'disk failure'); end",
    );
    await assert.rejects(b.query('insert into t values (100)'), /disk failure/);
    disk.exec('drop trigger fail');
  } finally {
    disk.close();
  }
  assert.equal(b.head, head);
  assert.equal(b.state, 'suspended');
  assert.deepEqual(await rows(b, 'select * from t'), []);
  assert.deepEqual(db.stats(), before);
});

test('integrity verification and cold reads detect damaged page data', async (t) => {
  const path = await folder(t);
  const db = await project(t, path);
  const disk = new DatabaseSync(join(path, 'neon.sqlite'));
  try {
    disk.exec("UPDATE pages SET data=x'0102' WHERE id=(SELECT min(id) FROM pages)");
  } finally {
    disk.close();
  }
  assert.throws(() => db.verify(), code('CORRUPT_STORAGE'));
  await assert.rejects(db.main.query('select 1'), code('CORRUPT_STORAGE'));
});

test('acknowledged state survives forced process exit during the next transaction', async (t) => {
  const path = await folder(t);
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {Neon} from 'neon-typescript';
    const db=await Neon.open(process.argv[1]);
    await db.main.exec('create table crash(n int); insert into crash values (1)');
    const preview=await db.main.fork('preview');
    await preview.transaction(async tx=>{
      await tx.query('insert into crash values(2)');
      process.kill(process.pid,'SIGKILL');
    });
  `,
      path,
    ],
    { cwd: new URL('..', import.meta.url), stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let errors = '';
  child.stderr.on('data', (data) => (errors += data));
  const [status, signal] = await once(child, 'exit');
  assert.equal(status, null, errors);
  assert.equal(signal, 'SIGKILL');
  const reopened = await project(t, path);
  assert.deepEqual(await rows(reopened.main, 'select * from crash'), [{ n: 1 }]);
  assert.deepEqual(await rows(reopened.branch('preview'), 'select * from crash'), [{ n: 1 }]);
  reopened.verify();
});

test('verification checks page identities and avoids adopting another SQLite application', async (t) => {
  const path = await folder(t);
  const file = join(path, 'neon.sqlite');
  const other = await folder(t);
  const foreign = new DatabaseSync(join(other, 'neon.sqlite'));
  try {
    foreign.exec('create table example(n integer); insert into example values (17)');
    await assert.rejects(Neon.open(other), code('UNSUPPORTED_FORMAT'));
    assert.equal(foreign.prepare('select n from example').get().n, 17);
  } finally {
    foreign.close();
  }
  const db = await project(t, path);
  const disk = new DatabaseSync(file);
  try {
    disk.exec('UPDATE pages SET digest=zeroblob(32) WHERE id=(SELECT min(id) FROM pages)');
  } finally {
    disk.close();
  }
  assert.throws(() => db.verify(), code('CORRUPT_STORAGE'));
});

test('simultaneous initializers converge and a competing import leaves the winner intact', async (t) => {
  const path = await folder(t);
  const [one, two] = await Promise.all([project(t, path), project(t, path)]);
  assert.equal(one.main.info.id, two.main.info.id);
  assert.equal(one.stats().versions, 1);
  const bytes = await one.main.export();
  const dest = await folder(t);
  const attempts = await Promise.allSettled([
    project(t, dest, { load: bytes }),
    project(t, dest, { load: bytes }),
  ]);
  assert.equal(attempts.filter((x) => x.status === 'fulfilled').length, 1);
  assert.ok(code('EXISTS')(attempts.find((x) => x.status === 'rejected').reason));
  assert.equal(attempts.find((x) => x.status === 'fulfilled').value.verify().versions, 1);
});

test('a whole branch tree can outlive pruning of its original source versions', async (t) => {
  const path = await folder(t);
  const db = await project(t, path);
  const main = db.main;
  await main.exec('create table tags(v int); insert into tags values(0)');
  const root = main.head;
  const base = db.stats();
  const leaves = [];
  for (let i = 0; i < 40; i++) {
    const parent = i === 0 ? main : leaves[Math.floor((i - 1) / 2)];
    leaves.push(await parent.fork('branch-' + i));
  }
  assert.equal(db.stats().storedBytes, base.storedBytes);
  await main.query('update tags set v=1');
  await leaves[0].query('update tags set v=2');
  await leaves[39].query('update tags set v=3');
  await delay(5);
  db.prune(new Date());
  assert.throws(() => main.resolve(root), code('HISTORY_UNAVAILABLE'));
  await db.close();
  const again = await project(t, path);
  for (const [name, expected] of [
    ['main', 1],
    ['branch-0', 2],
    ['branch-38', 0],
    ['branch-39', 3],
  ]) {
    const branch = again.branch(name);
    assert.deepEqual(await rows(branch, 'select * from tags'), [{ v: expected }]);
    await branch.suspend();
  }
  for (let i = 39; i >= 0; i--) await again.deleteBranch('branch-' + i);
  assert.ok(again.prune().pagesRemoved > 0);
  assert.equal(again.verify().images, 1);
});
