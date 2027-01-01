# Operating a local project

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

[Storage and compute](#storage-and-compute) · [Queries and transactions](#queries-and-transactions) · [Recovery and retention](#recovery-and-retention) · [PostgreSQL clients](#postgresql-clients)

## Storage and compute

A directory holds one project in `neon.sqlite`. SQLite uses its write-ahead log and full synchronous commits. Keep the project on a local filesystem that supports SQLite locking. Use `Neon.open()` for the in-memory variant.

A branch points to an immutable version. Each version references an image consisting of a PostgreSQL file directory and an ordered list of page IDs. The page store splits the PGP1 format from `postgres-database` at its 8 KiB block boundaries. SHA-256 identifies shared pages. Deflate compresses each page independently. A checksum covers the directory and ordered page map for incremental images. Each referenced page is verified as the image is read. Earlier images carry a checksum over the raw checkpoint.

Forking adds a branch and its first version, both referencing an existing image. Fork time depends primarily on the metadata transaction. Reset and restore also reuse the selected image. Subsequent writes on either branch leave the other branch’s pages available.

A cold start reads the complete image, verifies the checksum and starts a private PostgreSQL instance. When `postgres-database` provides `saveIncremental()`, each write transfers the file directory, page references and changed blocks. The store hashes changed blocks, copies existing page IDs for unchanged blocks, and publishes the image and branch head in one SQLite transaction. Directory and page map work scales with the file and page count. Earlier drivers use full checkpoints and the same shared page store.

The first incremental commit upgrades a project from storage version 1 to version 2. This release opens both versions. If an earlier client reports `UNSUPPORTED_FORMAT`, open the project with a version 2 reader. Use a raw or gzip export from that reader to move a snapshot into a fresh version 1 project. Use the same version of the library for all active project handles.

PostgreSQL visibility hints can change physical pages during a scan. Those pages join the next write’s checkpoint. Plan memory for the live database, checkpoint buffers and each concurrent compute. Batch inserts and updates using one transaction, a multi-row statement or `copyFrom()`.

The local storage model uses checkpoint versions as recovery points. The [upstream Neon page server](https://github.com/neondatabase/neon/blob/main/docs/pageserver.md) describes the distributed design with WAL services, remote storage and page requests by log position. This package keeps both computation and storage on one host.

## Queries and transactions

```ts
import { Neon, sql, identifier } from 'neon-typescript';

const project = await Neon.open('./work', { idleTimeoutMs: 60_000, worker: true });
try {
  const main = project.main;
  await main.query('CREATE TABLE IF NOT EXISTS products (id int PRIMARY KEY, label text)');
  await main.transaction(async tx => {
    await tx.query('INSERT INTO products VALUES ($1, $2) ON CONFLICT DO NOTHING', [10, 'tea']);
    await tx.transaction(async savepoint => {
      await savepoint.query('UPDATE products SET label=$1 WHERE id=$2', ['green tea', 10]);
    });
  });

  const query = sql`SELECT label FROM ${identifier('products')} WHERE id=${10}`;
  const result = await main.query<{ label: string }>(query, [], { signal: AbortSignal.timeout(5000) });
  console.log(result.rows);
  await main.suspend();
} finally {
  await project.close();
}
```

Each embedded branch processes operations in submission order. Different branches can run independently. Use the transaction handle for every call in its callback. Throw to abort the operation, use `tx.rollback()` for an explicit early rollback, or use `tx.transaction()` for a savepoint. Finish SQL transaction blocks in one `exec()` call. A script or callback publishes at most one version at its successful boundary. After an error, the project releases the in-memory compute and reloads the last published version on demand.

A compute compares PostgreSQL transaction IDs and unlogged sequence state across operations. This captures writes through functions and writable common table expressions. A plain table scan can update visibility hints and leave the version unchanged. Session settings, prepared plans, temporary objects and cached sequence values belong to a running compute. Use persistent PostgreSQL tables, schemas and functions for state shared across cold starts. Configure project behavior through the TypeScript options.

`branch.state` reports the embedded compute. Its default idle timeout is five minutes. Use `idleTimeoutMs: 0` to close after each operation. `worker: true` enables in-flight query cancellation with an AbortSignal. In-process queries check the signal before starting. The project drains queued embedded work and shuts down its PostgreSQL endpoints on `close()`. Both project and endpoint support asynchronous disposal.

### Bulk input and output

```js
await main.copyFrom('COPY products FROM STDIN WITH (FORMAT csv)', ['11,coffee\n', '12,cocoa\n']);
const csv = await main.copyTo('COPY (SELECT * FROM products ORDER BY id) TO STDOUT WITH (FORMAT csv, HEADER)');
console.log(new TextDecoder().decode(csv));
```

The embedded COPY API accepts text, bytes and synchronous or asynchronous iterables. The engine buffers a batch in memory. Choose a batch size that leaves room for the checkpoint.

## Recovery and retention

`branch.head` is the current project-wide version ID. Each branch has its own history beginning at creation. `branch.info.parentVersion` records the parent’s selected version at fork or reset. Read `branch.history({ limit: 20 })` newest first. Use the last returned ID as `before` for the next page. Metadata accessors report published state, so await a pending mutation before reading its result.

| Point | How it resolves |
| --- | --- |
| `42` | The retained version with that ID on this branch |
| `new Date('2026-06-01T10:05:30.000Z')` | The latest version at or before that time inside the branch’s retained window |
| `{ snapshot: 'release' }` | The exact version pinned by the named snapshot |

Timestamps have millisecond precision. When several changes share a millisecond, the greatest version ID wins. Choose an ID or a snapshot for an exact boundary. The CLI accepts the same points as a positive integer, an ISO timestamp with zone, or `@release`.

```js
const release = await main.snapshot('release');
const preview = await main.fork('preview', { at: release.version });
await preview.query('UPDATE products SET label=$1 WHERE id=$2', ['oolong', 10]);

const before = preview.head;
await preview.reset({ ifHead: before });
await preview.restore(before);
await preview.restore({ snapshot: 'release' }, { from: 'main', ifHead: preview.head });
```

`reset()` copies the parent’s current image and updates the branch’s fork point. `restore()` copies a selected image while preserving lineage. Both append a new version to the target. `ifHead` checks the target at publication. The preceding version remains available through the retention window.

Use `branch.readAt(point, callback)` for several historical queries in a single read-only transaction, or `branch.queryAt(point, sql, params)` for a single query. A fork gives a historical point a writable life of its own.

### Keep and reclaim history

- `project.prune()` collects images and pages that have become unreachable through branch deletion.
- `project.prune(cutoffDate)` also expires earlier versions on unprotected branches. It retains the active version at the cutoff, all later versions and every snapshot pin. A pinned version remains available by name or ID even before the time window.
- `branch.listSnapshots()` lists pins. `await branch.dropSnapshot(name)` releases one. Prune again to reclaim its eligible data.
- `await branch.protect()` preserves history and guards management operations including restore, reset, rename and deletion. SQL writes stay enabled. Use `protect(false)` to resume management.
- `await branch.setExpiration(date)` marks a preview for cleanup. Call `await project.sweep()` or `neon-local sweep` to remove eligible expired leaves. A child, a snapshot or pending embedded operation keeps a branch alive. Use `setExpiration(null)` to retain the branch.
- `await child.detach()` makes a child independent of its parent. Use `await branch.delete()` to remove a leaf after releasing its pins. The root keeps the name `main`.

Use `project.stats()` for physical page counts, version counts and payload bytes. `storedBytes` covers compressed pages, headers and page maps. SQLite also allocates index, row, journal and free space. Reclaimed bytes become available for reuse. `project.verify()` checks SQLite integrity, foreign keys, heads and every reconstructed image. Run this full scan during maintenance.

### Portable backups

```sh
neon-local --dir ./work export main ./release.gz --at @release
neon-local --dir ./recovered import ./release.gz
neon-local --dir ./recovered verify
```

Export writes a new file with owner-only permissions. The gzip checkpoint carries one PostgreSQL image. Keep the project directory for the complete branch graph and history. Close all project handles before copying a directory. Load trusted checkpoints with `Neon.open(directory, { load: bytes })` in a fresh project, or with `Postgres.open('memory://', { load: bytes })` from a compatible version of `postgres-database`.

For in-process transfers, `await branch.export(branch.head, { compression: 'none' })`
returns the raw checkpoint. Both packages accept these bytes directly. Use
`await branch.export()` for a smaller gzip file, or pass a recovery point as
the first argument to select an earlier version.

## PostgreSQL clients

```js
import pg from 'pg';

const endpoint = await main.listen();
const client = new pg.Client({ connectionString: endpoint.url });
try {
  await client.connect();
  console.log((await client.query('SELECT $1::int + 1 AS n', [41])).rows);
} finally {
  await client.end();
  await endpoint.close();
}
```

The server speaks [PostgreSQL protocol v3](https://www.postgresql.org/docs/18/protocol-flow.html) on IPv4 loopback. It uses the `postgres` user and database, password authentication over local plaintext TCP, and up to four concurrent sessions by default. Use it for trusted local clients. Each connection receives a separate compute with full local database privileges. Keep the connection URL private. Use the embedded `copyFrom()` API for COPY input, and simple SQL or prepared statements for client writes. Each wire request group fits within 64 MiB.

- `listen()` opens a writable session at the current head. Explicit transactions publish on commit. A disconnect discards an open transaction.
- `listen({ readOnly: true })` gives each new session the latest published version at connection time. Reconnect to refresh that view.
- `listen({ at: point })` resolves one historical version for every connection. Pin it with a named snapshot when pruning history.

Separate processes and wire sessions can read the same project. Each writer compares its starting version with the branch head inside the publication transaction. A stale writer receives `NeonError` with code `CONFLICT`, or SQLSTATE `40001` over the wire. Writable wire sessions also reconnect on a stale head between requests, preserving the meaning of prepared plans and session settings. Retry the complete transaction on fresh state when its external effects are safe to repeat.

Use `isNeonError(error, 'CONFLICT')` to narrow project errors. PostgreSQL errors retain their SQLSTATE and `DatabaseError` class. The package exposes the same error classes at its root and at `neon-typescript/errors`.
