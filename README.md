# Neon TypeScript — Local PostgreSQL branching and point-in-time recovery

Fork a PostgreSQL database to test a migration or preview a price change. Each branch shares stored pages with its parent and starts its own compute on the first query. This independent implementation follows [Neon’s branching model](https://neon.com/docs/introduction/branching).

Node.js 22.15+ · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/neon-typescript/blob/main/FEATURES.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

Run the [orders example](examples/orders.mjs) from the checkout.

```sh
npm ci
npm run example
```

A 10% discount changes the trial total to 900 cents. The original orders still total 1,000 cents. The demo also restores a snapshot and reads it after restarting compute.

```text
Main and trial totals in cents 1000 900
New column "public"."orders"."promotion"
Total before deletion 1000
Recovered total after a cold start 1000
```

## Preview a change

After building, save this as `preview.mjs` in the checkout and run `node preview.mjs`. Compare the totals and look for the new `offer` column.

```js
import { Neon, diffSchemas } from 'neon-typescript';

const project = await Neon.open();
try {
  const main = project.main;
  await main.exec(`
    CREATE TABLE orders (id int PRIMARY KEY, cents int);
    INSERT INTO orders VALUES (1, 1000);
  `);
  const preview = await main.fork('discount');
  await preview.transaction(async tx => {
    await tx.query('ALTER TABLE orders ADD COLUMN offer text');
    await tx.query('UPDATE orders SET cents = $1, offer = $2', [900, 'WELCOME']);
  });

  console.log((await main.query('SELECT cents FROM orders')).rows);    // [{ cents: 1000 }]
  console.log((await preview.query('SELECT cents FROM orders')).rows); // [{ cents: 900 }]
  console.log((await diffSchemas(main, preview)).added[0].name);       // "public"."orders"."offer"
} finally {
  await project.close();
}
```

[Snapshot recovery](docs/branching.md#recover-data) · [CLI](docs/branching.md#work-from-the-terminal) · [PostgreSQL clients](docs/branching.md#connect-a-postgresql-client) · [Operations](docs/operations.md)
