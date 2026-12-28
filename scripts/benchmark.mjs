import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Postgres } from 'postgres-database';
import { Neon } from 'neon-typescript';

const [rows = 25000, branches = 100] = process.argv.slice(2).map(Number);
assert.ok(Number.isSafeInteger(rows) && rows > 0);
assert.ok(Number.isSafeInteger(branches) && branches > 0);
const dir = await mkdtemp(join(tmpdir(), 'neon-bench-'));
let db;
try {
  db = await Neon.open(dir);
  await db.main.exec(`
    CREATE TABLE orders(id integer PRIMARY KEY, name text, cents integer);
    INSERT INTO orders SELECT n, repeat(n::text,12), 100 FROM generate_series(1,${rows}) AS n;
  `);
  const base = db.stats();
  await db.main.suspend();
  const start = performance.now();
  for (let i = 0; i < branches; i++) await db.main.fork('trial/' + i);
  const forkMs = performance.now() - start;
  const shared = db.stats();
  assert.equal(shared.images, base.images);
  assert.equal(shared.pages, base.pages);
  assert.equal(shared.storedBytes, base.storedBytes);
  assert.equal(db.main.state, 'suspended');
  const first = db.branch('trial/0');
  const cold = performance.now();
  assert.equal((await first.query('SELECT sum(cents) AS total FROM orders')).rows[0].total, rows * 100);
  const coldMs = performance.now() - cold;
  const write = performance.now();
  await first.query('UPDATE orders SET cents=cents+1 WHERE id=1');
  const updateMs = performance.now() - write;
  const after = db.stats();
  const samples = [];
  for (let i = 0; i < 7; i++) {
    const before = performance.now();
    await first.query('UPDATE orders SET cents=cents+1 WHERE id=1');
    samples.push(performance.now() - before);
  }
  samples.sort((a, b) => a - b);
  await db.close();
  db = await Neon.open(dir);
  assert.equal((await db.main.query('SELECT cents FROM orders WHERE id=1')).rows[0].cents, 100);
  assert.equal((await db.branch('trial/0').query('SELECT cents FROM orders WHERE id=1')).rows[0].cents, 108);
  console.log(
    JSON.stringify(
      {
        rows,
        branches,
        forkMs: +forkMs.toFixed(2),
        coldMs: +coldMs.toFixed(2),
        updateMs: +updateMs.toFixed(2),
        checkpointMode: typeof Postgres.prototype.saveIncremental === 'function' ? 'incremental' : 'full',
        medianUpdateMs: +samples[3].toFixed(2),
        pagePayloadBytes: base.storedBytes,
        extraPayloadBytesForForks: shared.storedBytes - base.storedBytes,
        pagesAddedAfterScanAndUpdate: after.pages - shared.pages,
        extraPayloadBytesAfterScanAndUpdate: after.storedBytes - shared.storedBytes,
      },
      null,
      2,
    ),
  );
} finally {
  await db?.close();
  await rm(dir, { recursive: true, force: true });
}
