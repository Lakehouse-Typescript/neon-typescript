import assert from 'node:assert/strict';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { Postgres } from 'postgres-database';
import { unpack } from '../dist/pages.js';
import { code, project, rows } from './helpers.mjs';

test('raw exports and gzip exports preserve the same point across engines', async (t) => {
  const db = await project(t);
  const branch = db.main;
  await branch.exec('create table events as select 9007199254740993::bigint as id');
  const point = branch.head;
  await branch.query('update events set id = 10');
  const raw = await branch.export(point, { compression: 'none' });
  const zipped = await branch.export(point);
  assert.deepEqual(Buffer.from(raw), gunzipSync(zipped));
  const view = Buffer.alloc(raw.length + 5);
  view.set(raw, 3);
  assert.deepEqual(unpack(view.subarray(3, -2)).checksum, unpack(zipped).checksum);
  await assert.rejects(branch.export(point, { compression: 'z' }), code('INVALID_ARGUMENT'));
  const pg = await Postgres.open('memory://', { load: raw });
  try {
    assert.deepEqual(await rows(pg, 'select * from events'), [{ id: 9007199254740993n }]);
  } finally {
    await pg.close();
  }
  const imported = await project(t, 'memory://', { load: raw });
  raw.fill(0);
  assert.deepEqual(await rows(imported.main, 'select * from events'), [{ id: 9007199254740993n }]);
  assert.deepEqual(await rows(branch, 'select * from events'), [{ id: 10 }]);
  assert.deepEqual(db.verify(), db.stats());
});

test('incremental page maps reuse blocks and validate their order and contents', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { Pages, pageSchema } = await import('../dist/pages.js');
  const disk = new DatabaseSync(':memory:');
  t.after(() => disk.close());
  disk.exec(
    pageSchema + 'CREATE TABLE versions(id INTEGER PRIMARY KEY, image INTEGER); PRAGMA user_version=1',
  );
  const pages = new Pages(disk);
  const header = Buffer.from('5047503100000000', 'hex');
  const a = Buffer.alloc(8192, 1);
  const b = Buffer.alloc(8192, 2);
  const c = Buffer.alloc(8192, 3);
  const first = pages.put(unpack(Buffer.concat([header, a, b])));
  disk.prepare('INSERT INTO versions VALUES(1,?)').run(first);
  const changed = { header, references: Uint32Array.of(2, 0, 1), pages: c };
  const second = pages.put(changed, 1);
  assert.equal(disk.prepare('PRAGMA user_version').get().user_version, 2);
  assert.equal(disk.prepare('SELECT count(*) AS n FROM pages').get().n, 3);
  assert.deepEqual(pages.get(first), Buffer.concat([header, a, b]));
  assert.deepEqual(pages.get(second), Buffer.concat([header, b, c, a]));
  for (const references of [Uint32Array.of(3), Uint32Array.of(1, 0, 0), Uint32Array.of(1)]) {
    assert.throws(() => pages.put({ ...changed, references }, 1), code('CORRUPT_STORAGE'));
  }
  disk.prepare('UPDATE images SET blocks=zeroblob(length(blocks)) WHERE id=?').run(second);
  assert.throws(() => pages.get(second), code('CORRUPT_STORAGE'));
});

test('commits upgrade a version 1 store only when the driver supports incremental saves', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { join } = await import('node:path');
  const { folder } = await import('./helpers.mjs');
  const path = await folder(t);
  const db = await project(t, path);
  const disk = new DatabaseSync(join(path, 'neon.sqlite'));
  t.after(() => disk.close());
  const format = () => disk.prepare('PRAGMA user_version').get().user_version;
  assert.equal(format(), 1);
  const main = db.main;
  await main.exec(
    'create table data as select i, repeat(md5(i::text), 4) as txt from generate_series(1, 2000) as i',
  );
  assert.equal(format(), typeof Postgres.prototype.saveIncremental === 'function' ? 2 : 1);
  const branch = await main.fork('trial');
  const before = db.stats().pages;
  await branch.query("update data set txt='new' where i=1");
  assert.ok(db.stats().pages - before < before / 2);
  await branch.suspend();
  assert.deepEqual(await rows(branch, 'select txt from data where i=1'), [{ txt: 'new' }]);
  assert.notDeepEqual(await rows(main, 'select txt from data where i=1'), [{ txt: 'new' }]);
  await branch.reset();
  await branch.query("update data set txt='reset' where i=2");
  await branch.suspend();
  assert.deepEqual(await rows(branch, 'select txt from data where i=2'), [{ txt: 'reset' }]);
  assert.deepEqual(db.verify(), db.stats());
});
