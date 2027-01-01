# Neon TypeScript

Try a migration or price change on a branch of a local PostgreSQL database. Each branch shares pages with its parent and starts its own database engine on the first query. This independent implementation follows [Neon’s branching model](https://neon.com/docs/introduction/branching).

Node.js 22.15+ · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/neon-typescript/blob/main/FEATURES.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

From the repository root, run the [orders example](examples/orders.mjs). It takes a snapshot before applying a 10% discount on a trial branch.

```sh
npm ci
npm run demo
```

Compare the two totals. The trial drops to 900 cents while the main branch stays at 1,000. After restoring the snapshot and restarting the database engine, the demo reads the original total again.

```text
Main and trial totals in cents 1000 900
New column "public"."orders"."promotion"
Total before deletion 1000
Recovered total after a cold start 1000
```

## Preview a change

Save this as `preview.mjs` in the same directory and run `node preview.mjs`. The `discount` branch gets a lower price and a new `offer` column. `diffSchemas` shows exactly which column changed.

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

## Command line

After `npm run build`, use `node dist/cli.js --help` for options or `node dist/cli.js --version` to check the version. The installed command is `neon-local`.

In an initialized project, run `node dist/cli.js branches` to find the branch names. Use `diff` with the original branch first and the trial branch second to review a discount before publishing it.

[Snapshot recovery](docs/branching.md#recover-data) · [CLI](docs/branching.md#work-from-the-terminal) · [PostgreSQL clients](docs/branching.md#connect-a-postgresql-client) · [Operations](docs/operations.md)

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `neon-local`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `neon-local` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/neon-local" --version
```
