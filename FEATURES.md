# Neon TypeScript features

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line)

[Operations](docs/operations.md)

## Branch a project

- Start in memory or open a durable project directory.
- Fork the latest state, a historical version, a timestamp or a named snapshot.
- Create nested branches, rename them, detach them and reset from the parent.
- Protect long-lived branches and sweep expired previews.
- Compare tables, views, columns, constraints, indexes and sequences.

## Run PostgreSQL

- Bind query parameters, use tagged SQL, run scripts and pass iterable input to the embedded COPY API.
- Group changes into one transaction and use nested savepoints.
- Choose worker execution to cancel a running query.
- Release idle embedded compute and resume on demand.
- Connect local PostgreSQL clients with simple queries, prepared statements and explicit transactions.
- Stream `COPY FROM STDIN` into a branch with `Neon.open(directory, { worker: true })` and a `postgres-database` build that exposes `protocolWithInput`. The server acknowledges a committed batch after saving the branch revision. Send a preceding explicit `COMMIT` in its own request so each transaction gets its own durable acknowledgement.
- Open read-only sessions on the latest version or at a fixed historical point.

## Recover and verify

- Read earlier data while the current branch remains available.
- Restore from any retained version on the same branch or another branch.
- Protect a restore or reset with an expected target version.
- Pin named snapshots through history pruning.
- Export a database checkpoint and load it in a fresh project or directly in postgres-database.
- Inspect page sharing, collect unused payloads and verify stored database images.
