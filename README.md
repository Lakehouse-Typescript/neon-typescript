# Neon TypeScript — Local PostgreSQL branches

Fork a PostgreSQL database, try a migration, and recover an earlier version from Node.js. A new branch shares its parent’s stored pages and starts its own compute on the first query. Use the embedded API, the `neon-local` CLI, or a PostgreSQL client on loopback.

Node.js 22.15+ · [Quick start](#quick-start) · [Features](FEATURES.md) · [Recover data](#recover-data) · [Connect a client](#connect-a-postgresql-client) · [Development](#development) · [License](#license)

## Quick start

From this checkout, install the dependencies and run the orders example.

```sh
npm ci
npm run example
```

The [orders example](examples/orders.mjs) applies a 10% discount on a trial branch. The original orders still total 1,000 cents while the trial totals 900. It then restores the original orders from a snapshot and reads them again after restarting compute.

```text
Main and trial totals in cents 1000 900
New column "public"."orders"."promotion"
Total before deletion 1000
Recovered total after a cold start 1000
```

For another project, run `npm pack` here and install the archive with `npm install /path/to/neon-typescript-0.1.0.tgz`. Save the following as `preview.mjs` and run `node preview.mjs`.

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

Use `Neon.open('./orders-project')` to keep every branch and version on disk. Reopen the same directory and call `project.branch('discount')` to continue. `Neon.open()` keeps the project in memory for the life of the handle.

## Recover data

In the quick start, put this block inside `try`, after the queries and before `finally`. It uses the existing `main` branch. A historical query runs in a separate, read-only transaction. Restore appends a version, so you can still inspect the state immediately before the restore.

```js
await main.snapshot('release');
await main.query('DELETE FROM orders WHERE id = $1', [1]);
const afterDelete = main.head;

const past = await main.queryAt({ snapshot: 'release' }, 'SELECT * FROM orders');
console.log(past.rows);
await main.restore({ snapshot: 'release' }, { ifHead: afterDelete });
```

Every recovery point accepts a version number, a JavaScript `Date`, or a named snapshot. Use `main.history()` to inspect the timeline and `main.fork('audit', { at: afterDelete })` to investigate a specific version. See [recovery and retention](docs/operations.md#recovery-and-retention) for cutoff rules.

## Work from the terminal

After `npm run build`, try these commands in a fresh project. The CLI uses `.neon` in the current directory by default. Choose a different directory with `--dir`.

```sh
node dist/cli.js init
node dist/cli.js sql main 'CREATE TABLE items (name text); INSERT INTO items VALUES ($$tea$$)'
node dist/cli.js snapshot main release
node dist/cli.js branch trial --from main --at @release
node dist/cli.js sql trial 'ALTER TABLE items ADD COLUMN cents int'
node dist/cli.js sql trial 'UPDATE items SET cents = $1 RETURNING *' --params '[400]'
node dist/cli.js diff main trial
node dist/cli.js history trial
node dist/cli.js reset trial
node dist/cli.js verify
```

The installed command is `neon-local`. Run `neon-local --help` for all commands. Results use JSON with decimal strings for large integers and PostgreSQL hex text for byte arrays. Use `neon-local sql main - < migration.sql` for a script.

## Connect a PostgreSQL client

```sh
neon-local serve trial
```

Open the printed URL in `psql` or pass it as `connectionString` to `pg`. The endpoint uses a fresh password and a free port on `127.0.0.1`. Treat the URL as a credential. For a fixed password, set `NEON_LOCAL_PASSWORD` in the server environment and supply it separately to the client. Stop the endpoint with Ctrl+C.

Use `neon-local serve main --at @release` to open a historical database for inspection. In an application, call `await main.listen({ readOnly: true })` and use the returned `url`. [Connection semantics](docs/operations.md#postgresql-clients) cover session lifetime, read views and concurrent writes.

## How it works

This independent local implementation follows [Neon’s branch model](https://neon.com/docs/introduction/branching). [postgres-database](https://github.com/Lakehouse-Typescript/postgres-database) runs PostgreSQL in TypeScript. A project uses SQLite for branch metadata, immutable checkpoint manifests and content-addressed 8 KiB pages.

Forks and restores update metadata. Cold starts reassemble a database in memory. A durable write checkpoints the database and stores changed pages, so memory use and checkpoint work scale with database size. Group related writes in a transaction to pay for one checkpoint. This design fits local development, repeatable tests and embedded data tools. [Storage and compute](docs/operations.md#storage-and-compute) explains the boundaries of the local model.

## Guides

[Operations](docs/operations.md) · [Orders example](examples/orders.mjs)

## Development

| Command | What it checks |
| --- | --- |
| `npm test` | Strict compilation, public types, SQL, recovery, concurrency, endpoint and CLI behavior |
| `npm run format:check` | Source, tests, examples and scripts |
| `npm run test:packed` | Installation, declarations, CLI and example in a fresh consumer project |
| `npm run test:postgres` | SQL results against a disposable native PostgreSQL cluster using `psql` |
| `npm run benchmark -- 25000 100` | Page sharing, cold reads, writes and reopening 100 branches over 25,000 rows |

The reference check uses the PostgreSQL binaries reported by `pg_config --bindir`. Set `PG_BINDIR` to select another version. Run as an ordinary user with permission to create a temporary cluster.

## License

[Apache License 2.0](LICENSE)
