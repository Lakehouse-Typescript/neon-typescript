// Run `npm run demo` from the repository root.

import assert from 'node:assert/strict';
import { Neon, diffSchemas } from 'neon-typescript';

const db = await Neon.open();
try {
  const main = db.main;
  await main.exec(`
    CREATE TABLE orders (id integer PRIMARY KEY, total_cents integer CHECK (total_cents >= 0));
    INSERT INTO orders VALUES (1, 600), (2, 400);
  `);
  await main.snapshot('before-discount');
  const original = db.stats();
  const trial = await main.fork('discount');
  const bytesShared = db.stats().storedBytes === original.storedBytes;
  assert.ok(bytesShared);

  await trial.transaction(async (tx) => {
    await tx.exec('ALTER TABLE orders ADD COLUMN promotion text');
    await tx.query('UPDATE orders SET total_cents = total_cents * 9 / 10, promotion = $1', ['WELCOME']);
  });
  const total = 'SELECT sum(total_cents) AS cents FROM orders';
  const before = (await main.query(total)).rows[0].cents;
  const after = (await trial.query(total)).rows[0].cents;
  assert.deepEqual([before, after], [1000, 900]);
  console.log('Main and trial totals in cents', before, after);
  const diff = await diffSchemas(main, trial);
  console.log('New column', diff.added[0].name);

  await main.exec('DELETE FROM orders');
  const version = main.head;
  const past = await main.queryAt({ snapshot: 'before-discount' }, total);
  console.log('Total before deletion', past.rows[0].cents);
  await main.restore({ snapshot: 'before-discount' }, { ifHead: version });
  await main.suspend();
  const recovered = (await main.query(total)).rows[0].cents;
  assert.equal(recovered, before);
  console.log('Recovered total after a cold start', recovered);
} finally {
  await db.close();
}
