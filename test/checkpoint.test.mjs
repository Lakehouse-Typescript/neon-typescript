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
