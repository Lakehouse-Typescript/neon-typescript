import { gzipSync } from 'node:zlib';
import {
  Queryable,
  type QueryOptions,
  type Result,
  type Row,
  type Sql,
  type Transaction,
  type TransactionOptions,
} from 'postgres-database';
import { listen, type Endpoint, type ListenOptions } from './server.js';
import { Compute, type Runtime } from './compute.js';
import { invalid } from './errors.js';
import type {
  BranchInfo,
  BranchOptions,
  ExportOptions,
  HistoryOptions,
  Point,
  RestoreOptions,
  Snapshot,
  Version,
} from './types.js';

export class Branch extends Queryable {
  readonly #runtime: Runtime;
  readonly #id: string;

  /** @internal */
  static attach(runtime: Runtime, id: string): Branch {
    return new Branch(runtime, id);
  }

  private constructor(runtime: Runtime, id: string) {
    super();
    this.#runtime = runtime;
    this.#id = id;
  }

  get info(): BranchInfo {
    return this.#runtime.store.branch(this.#id);
  }
  get name(): string {
    return this.info.name;
  }
  get head(): number {
    return this.info.head;
  }
  get state(): 'active' | 'suspended' {
    return this.#runtime.state(this.#id);
  }

  query<T = Row>(
    query: string | Sql,
    params?: readonly unknown[],
    options?: QueryOptions,
  ): Promise<Result<T>> {
    return this.#runtime.execute(this.#id, (db) => db.query<T>(query, params, options));
  }

  exec(script: string, options?: QueryOptions): Promise<Result[]> {
    return this.#runtime.execute(this.#id, (db) => db.exec(script, options));
  }

  copyFrom(command: string, data: Parameters<Queryable['copyFrom']>[1]): Promise<number> {
    return this.#runtime.execute(this.#id, (db) => db.copyFrom(command, data));
  }

  copyTo(command: string): Promise<Uint8Array> {
    return this.#runtime.execute(this.#id, (db) => db.copyTo(command));
  }

  transaction<T>(work: (tx: Transaction) => Promise<T> | T, options?: TransactionOptions): Promise<T> {
    let rolledBack = false;
    return this.#runtime.execute(
      this.#id,
      (db) =>
        db.transaction(async (tx) => {
          const value = await work(tx);
          rolledBack = tx.closed;
          return value;
        }, options),
      () => rolledBack,
    );
  }

  /** Execute a read-only transaction on a disposable compute at a retained point. */
  readAt<T>(at: Point, work: (tx: Transaction) => Promise<T> | T): Promise<T> {
    return this.#runtime.run(this.#id, async () => {
      const compute = await Compute.open(this.#runtime.store, this.#id, this.#runtime.worker, at);
      try {
        return await compute.db.transaction(work, { readOnly: true });
      } finally {
        await compute.db.close();
      }
    });
  }

  queryAt<T = Row>(
    at: Point,
    query: string | Sql,
    params?: readonly unknown[],
    options?: QueryOptions,
  ): Promise<Result<T>> {
    return this.readAt(at, (tx) => tx.query<T>(query, params, options));
  }

  history(options: HistoryOptions = {}): Version[] {
    return this.#runtime.store.history(this.#id, options);
  }

  resolve(at?: Point): Version {
    return this.#runtime.store.point(this.#id, at);
  }

  fork(name: string, options: Omit<BranchOptions, 'from'> = {}): Promise<Branch> {
    return this.#runtime.run(
      this.#id,
      () => new Branch(this.#runtime, this.#runtime.store.fork(this.#id, name, options)),
    );
  }

  restore(at: Point, options: RestoreOptions = {}): Promise<Version> {
    return this.#runtime.run(this.#id, async () => {
      const version = this.#runtime.store.restore(this.#id, options.from, at, options.ifHead, false);
      await this.#runtime.suspend(this.#id);
      return version;
    });
  }

  reset(options: Pick<RestoreOptions, 'ifHead'> = {}): Promise<Version> {
    return this.#runtime.run(this.#id, async () => {
      const version = this.#runtime.store.restore(this.#id, undefined, undefined, options.ifHead, true);
      await this.#runtime.suspend(this.#id);
      return version;
    });
  }

  snapshot(name: string, at?: Point): Promise<Snapshot> {
    return this.#runtime.run(this.#id, () => this.#runtime.store.snapshot(this.#id, name, at));
  }

  listSnapshots(): Snapshot[] {
    return this.#runtime.store.snapshots(this.#id);
  }

  dropSnapshot(name: string): Promise<void> {
    return this.#runtime.run(this.#id, () => this.#runtime.store.dropSnapshot(this.#id, name));
  }

  rename(name: string): Promise<void> {
    return this.#runtime.run(this.#id, () => this.#runtime.store.rename(this.#id, name));
  }

  protect(value = true): Promise<void> {
    return this.#runtime.run(this.#id, () => this.#runtime.store.protect(this.#id, value));
  }

  setExpiration(expiresAt: Date | null): Promise<void> {
    return this.#runtime.run(this.#id, () => this.#runtime.store.expire(this.#id, expiresAt));
  }

  detach(): Promise<void> {
    return this.#runtime.run(this.#id, () => this.#runtime.store.detach(this.#id));
  }

  delete(): Promise<void> {
    return this.#runtime.run(this.#id, async () => {
      this.#runtime.store.delete(this.#id);
      await this.#runtime.suspend(this.#id);
    });
  }

  /** A gzip or raw checkpoint suitable for Postgres.open or Neon.open. */
  export(at?: Point, { compression = 'gzip' }: ExportOptions = {}): Promise<Uint8Array> {
    return this.#runtime.run(this.#id, () => {
      if (compression !== 'gzip' && compression !== 'none')
        invalid("Choose 'gzip' or 'none' for compression");
      const { bytes } = this.#runtime.store.load(this.#id, at);
      return compression === 'none' ? bytes : gzipSync(bytes);
    });
  }

  /** Serve PostgreSQL clients on the loopback interface. */
  listen(options: ListenOptions = {}): Promise<Endpoint> {
    return this.#runtime.run(this.#id, () => listen(this.#runtime, this.#id, options));
  }

  suspend(): Promise<void> {
    return this.#runtime.run(this.#id, () => this.#runtime.suspend(this.#id));
  }
}
