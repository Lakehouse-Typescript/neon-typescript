import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { sql, identifier, DatabaseError, NeonError, isNeonError, diffSchemas } from 'neon-typescript';
import * as errors from 'neon-typescript/errors';
import { code, project, rows } from './helpers.mjs';

test('schema differences keep removed objects in catalog order and distinguish object kinds', async () => {
  const catalog = (...rows) => ({
    head: 1,
    readAt: (_at, read) => read({ exec: async () => {}, query: async () => ({ rows }) }),
  });
  const object = (kind, member, definition) => ({
    schema_name: 'shop',
    relation: 'items',
    member,
    kind,
    definition,
  });
  const id = object('column', 'id', 'integer');
  const unique = object('constraint', 'id', 'UNIQUE (id)');
  const price = object('column', 'price', 'numeric');
  const diff = await diffSchemas(catalog(id, unique, price), catalog({ ...id, definition: 'bigint' }));
  assert.deepEqual(diff.added, []);
  assert.deepEqual(
    diff.changed.map(({ before, after }) => [before.definition, after.definition]),
    [['integer', 'bigint']],
  );
  assert.deepEqual(
    diff.removed.map(({ kind, name }) => [kind, name]),
    [
      ['constraint', '"shop"."items"."id"'],
      ['column', '"shop"."items"."price"'],
    ],
  );
});

test('a fork shares all pages, diverges on first write, and keeps its own identity sequence', async (t) => {
  const db = await project(t);
  const main = db.main;
  await main.exec(`
    CREATE TABLE orders (id INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, info jsonb);
    CREATE INDEX by_info ON orders USING gin(info);
    INSERT INTO orders (info) VALUES ('{"name":"Ada"}')
  `);
  const before = db.stats();
  const dev = await db.createBranch('feature/price');
  assert.equal(dev.info.parentVersion, main.head);
  assert.equal(dev.state, 'suspended');
  const shared = db.stats();
  assert.equal(shared.storedBytes, before.storedBytes);
  assert.equal(shared.pages, before.pages);
  assert.equal(shared.images, before.images);
  const inserted = await dev.query(
    sql`INSERT INTO ${identifier('orders')} (info) VALUES (${{ name: 'Mia' }}) RETURNING id`,
  );
  assert.equal(inserted.rows[0].id, 2);
  const changed = db.stats();
  assert.ok(changed.pages > shared.pages);
  assert.ok(changed.pages - shared.pages < shared.pages / 4);
  await main.query('INSERT INTO orders (info) VALUES ($1)', [{ name: 'Tom' }]);
  const head = main.head;
  assert.deepEqual((await main.sql`select id,info from orders where id=${2}`).rows, [
    { id: 2, info: { name: 'Tom' } },
  ]);
  assert.equal(main.head, head);
  assert.deepEqual(await rows(dev, 'select info from orders where id=2'), [{ info: { name: 'Mia' } }]);
  const sub = await db.createBranch('test', { from: dev.name });
  await dev.exec('drop table orders');
  assert.deepEqual(await rows(sub, 'select count(*) as n from orders'), [{ n: 2 }]);
  await assert.rejects(dev.delete(), code('HAS_CHILDREN'));
  await sub.detach();
  await dev.delete();
  const other = await db.createBranch('feature/price');
  await assert.rejects(dev.query('select 1'), code('NOT_FOUND'));
  assert.equal(other.info.parent, 'main');
  assert.equal(sub.info.parent, null);
  assert.equal(db.listBranches().length, 3);
  assert.deepEqual(db.verify(), db.stats());
});

test('one atomic version per transaction, nested savepoints, rollback and queue recovery', async (t) => {
  const db = await project(t);
  const b = db.main;
  await b.exec('create table events(id int primary key)');
  const before = b.history().length;
  await b.transaction(async (tx) => {
    await tx.query('insert into events values(1)');
    await assert.rejects(
      tx.transaction((inner) => inner.query('insert into events values(1)')),
      (e) => e instanceof DatabaseError && e.code === '23505',
    );
    await Promise.all([tx.query('insert into events values(2)'), tx.query('insert into events values(3)')]);
    await assert.rejects(b.query('select 1'), code('REENTRANT'));
    await assert.rejects(db.close(), code('REENTRANT'));
  });
  assert.equal(b.history().length, before + 1);
  const saved = b.head;
  await assert.rejects(
    b.transaction(async (tx) => {
      await tx.query('delete from events');
      throw new Error('rollback');
    }),
    /rollback/,
  );
  await b.transaction(async (tx) => {
    await tx.query('delete from events');
    await tx.rollback();
  });
  assert.equal(b.head, saved);
  await assert.rejects(b.exec('begin; delete from events'), code('TRANSACTION_OPEN'));
  await assert.rejects(b.exec('insert into events values(4); select 1/0'), { code: '22012' });
  assert.equal(b.head, saved);
  const [first, second] = await Promise.all([
    b.query('insert into events values(4)'),
    db.main.query('select count(*) as n from events'),
  ]);
  assert.equal(first.rowCount, 1);
  assert.equal(second.rows[0].n, 4);
  const current = b.head;
  await b.exec('BEGIN; DELETE FROM events; ROLLBACK');
  assert.equal(b.head, current);
  assert.equal((await rows(b, 'select count(*) as n from events'))[0].n, 4);
});

test('sequence writes through SELECT, a function and COPY all survive scale to zero', async (t) => {
  const b = (await project(t)).main;
  await b.exec(`create sequence s; create unlogged sequence u;
    create table notes(id int primary key, note text);
    create function add_note() returns int language sql as $$
      insert into notes values (1,'one') returning id
    $$`);
  const start = b.head;
  await b.query('SELECT add_note()');
  assert.notEqual(b.head, start);
  await b.query("select nextval('s')");
  await b.query("select nextval('s')");
  await b.query("select setval('u',42)");
  assert.equal(await b.copyFrom('COPY notes FROM STDIN', ['2\ttwo\n', '3\tthree\n']), 2);
  await b.suspend();
  assert.equal(b.state, 'suspended');
  assert.deepEqual(await rows(b, "select nextval('s') as s, nextval('u') as u"), [{ s: 3, u: 43 }]);
  assert.equal(
    Buffer.from(await b.copyTo('COPY (SELECT * FROM notes ORDER BY id) TO STDOUT')).toString(),
    '1\tone\n2\ttwo\n3\tthree\n',
  );
  assert.equal(b.state, 'active');
});

test('versions, time, snapshots, reset and restore preserve earlier states', async (t) => {
  const db = await project(t);
  const b = db.main;
  await b.exec("create table x(v text); insert into x values ('first')");
  const old = b.resolve();
  const pinned = await b.snapshot('release');
  assert.equal(pinned.version, old.id);
  await delay(5);
  await b.query("update x set v='second'");
  const second = b.head;
  assert.equal(b.resolve(old.createdAt).id, old.id);
  const dev = await b.fork('test', { at: old.createdAt });
  assert.deepEqual(await rows(dev, 'select * from x'), [{ v: 'first' }]);
  assert.equal((await dev.reset()).sourceVersion, second);
  assert.deepEqual(await rows(dev, 'select * from x'), [{ v: 'second' }]);
  await assert.rejects(b.restore(old.id, { ifHead: old.id }), code('CONFLICT'));
  assert.equal((await b.restore({ snapshot: 'release' }, { ifHead: second })).sourceVersion, old.id);
  assert.deepEqual(await rows(b, 'select * from x'), [{ v: 'first' }]);
  const restored = b.head;
  assert.deepEqual((await b.queryAt(second, 'select * from x')).rows, [{ v: 'second' }]);
  await assert.rejects(b.queryAt(second, 'delete from x'), { code: '25006' });
  assert.equal(b.head, restored);
  await dev.restore(old.id, { from: 'main' });
  assert.deepEqual(await rows(dev, 'select * from x'), [{ v: 'first' }]);
  assert.deepEqual(
    b.history({ limit: 1, before: restored }).map((v) => v.id),
    [second],
  );
  assert.throws(() => b.resolve(dev.head), code('HISTORY_UNAVAILABLE'));
  assert.throws(() => b.resolve(new Date(0)), code('HISTORY_UNAVAILABLE'));
  assert.throws(() => b.resolve(new Date(Date.now() + 1e6)), code('INVALID_ARGUMENT'));
  await assert.rejects(b.reset(), code('INVALID_ARGUMENT'));
});

test('protection, name validation, expiry and independent retained snapshots', async (t) => {
  const db = await project(t);
  const b = db.main;
  assert.equal(NeonError, errors.NeonError);
  assert.equal(isNeonError, errors.isNeonError);
  assert.equal(isNeonError(new Error()), false);
  for (const name of ['', ' name', 'x\n', '\0', '\udc00', 'é'.repeat(128)])
    await assert.rejects(db.createBranch(name), code('INVALID_ARGUMENT'));
  await assert.rejects(b.delete(), code('PROTECTED'));
  await assert.rejects(b.rename('new'), code('PROTECTED'));
  await assert.rejects(b.setExpiration(new Date(Date.now() + 60000)), code('PROTECTED'));
  await assert.rejects(db.createBranch('main'), code('EXISTS'));
  await assert.rejects(db.createBranch('x', { from: 'missing' }), code('NOT_FOUND'));
  const dev = await b.fork('__proto__', { protected: true });
  await assert.rejects(dev.delete(), code('PROTECTED'));
  await assert.rejects(dev.reset(), code('PROTECTED'));
  await dev.protect(false);
  const child = await dev.fork('child');
  await dev.rename('renamed');
  assert.equal(child.info.parent, 'renamed');
  await child.snapshot('before');
  await assert.rejects(child.snapshot('before'), code('EXISTS'));
  await assert.rejects(child.delete(), code('HAS_SNAPSHOTS'));
  await assert.rejects(child.dropSnapshot('missing'), code('NOT_FOUND'));
  const expires = new Date(Date.now() + 70);
  await dev.setExpiration(expires);
  await child.setExpiration(expires);
  await assert.rejects(dev.protect(), code('INVALID_ARGUMENT'));
  assert.deepEqual(await db.sweep(), []);
  await delay(85);
  assert.deepEqual(await db.sweep(), []);
  await child.dropSnapshot('before');
  assert.deepEqual(await db.sweep(), ['child', 'renamed']);
  assert.equal(db.stats().branches, 1);
});

test('automatic suspension and closing drain queued operations', async (t) => {
  const db = await project(t, 'memory://', { idleTimeoutMs: 25 });
  const b = db.main;
  await b.query('create table t(x int)');
  assert.equal(b.state, 'active');
  await delay(75);
  assert.equal(b.state, 'suspended');
  const writing = b.query('insert into t values(1)');
  const reading = b.query('select * from t');
  const closing = db.close();
  assert.equal(closing, db.close());
  await assert.rejects(b.query('select 1'), code('CLOSED'));
  await writing;
  assert.deepEqual((await reading).rows, [{ x: 1 }]);
  await closing;
  assert.equal(db.closed, true);
  assert.throws(() => db.listBranches(), code('CLOSED'));
});

test('worker cancellation discards the session and keeps the published version', async (t) => {
  const b = (await project(t, 'memory://', { worker: true })).main;
  await b.query('create table t(id int)');
  const head = b.head;
  const reason = new Error('query cancelled');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(reason), 80);
  try {
    await assert.rejects(
      b.exec('insert into t values(5); select pg_sleep(5)', { signal: ctrl.signal }),
      (error) => error === reason,
    );
  } finally {
    clearTimeout(timer);
  }
  assert.equal(b.head, head);
  assert.deepEqual(await rows(b, 'select * from t'), []);
});
