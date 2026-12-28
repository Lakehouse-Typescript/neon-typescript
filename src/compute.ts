import { AsyncLocalStorage } from 'node:async_hooks';
import { Postgres } from 'postgres-database';
import { invalid, NeonError } from './errors.js';
import { unpack, type Image, type IncrementalImage } from './pages.js';
import type { Store } from './store.js';
import type { NeonOptions, Point } from './types.js';

// Earlier engines ignore the option and return gzip. Both encodings carry the same page map.
async function checkpoint(db: {
  save(options: { compression: 'none' }): Promise<Uint8Array>;
}): Promise<Image> {
  return unpack(await db.save({ compression: 'none' }));
}

export async function seed(load?: Uint8Array): Promise<Image> {
  const db = await Postgres.open('memory://', { autovacuum: false, ...(load && { load }) });
  try {
    return await checkpoint(db);
  } finally {
    await db.close();
  }
}

// Checksummed PostgreSQL pages can emit WAL for visibility hints during a
// plain read. Track the next transaction id instead, plus unlogged sequences
// whose values can change without allocating an id.
interface Position {
  xid: string;
  sequences: string | null;
}

async function position(db: Postgres): Promise<Position> {
  const [result] = await db.exec(`
    SELECT pg_catalog.pg_snapshot_xmax(pg_catalog.pg_current_snapshot()) AS xid,
      (SELECT pg_catalog.json_agg(pg_catalog.json_build_array(c.oid,pg_catalog.pg_sequence_last_value(c.oid))
              ORDER BY c.oid)::pg_catalog.text
         FROM pg_catalog.pg_class c WHERE c.relkind='S' AND c.relpersistence='u') AS sequences
  `);
  const row = result!.rows[0]!;
  return { xid: row.xid, sequences: row.sequences };
}

const SYNC = Uint8Array.of(83, 0, 0, 0, 4);

export class Compute {
  private constructor(
    readonly db: Postgres,
    public version: number,
    private position: Position,
  ) {}

  static async open(
    store: Store,
    id: string,
    worker: boolean,
    at?: Point,
    readOnly = false,
  ): Promise<Compute> {
    const { bytes, version } = store.load(id, at);
    const db = await Postgres.open('memory://', {
      load: bytes,
      autovacuum: false,
      worker,
      ...(readOnly && { settings: { default_transaction_read_only: true } }),
    });
    try {
      return new Compute(db, version, await position(db));
    } catch (error) {
      await db.close().catch(() => {});
      throw error;
    }
  }

  /** A single embedded operation must end at a PostgreSQL transaction boundary. */
  async finish(store: Store, id: string) {
    const status = await this.db.protocol(SYNC);
    if (status.at(-1) !== 73) {
      throw new NeonError(
        'TRANSACTION_OPEN',
        'Use branch.transaction() or finish the transaction in the same script',
      );
    }
    await this.publish(store, id);
  }

  async publish(store: Store, id: string, readOnly = false) {
    // Even a SELECT can write through a function, a sequence, or a CTE.
    const current = await position(this.db);
    const previous = this.position;
    if (previous.sequences === current.sequences) {
      if (previous.xid === current.xid) return;
      // Explicit ROLLBACK consumes transaction ids too. A script can include
      // several transactions, so check the range before dismissing it.
      const [result] = await this.db.exec(`
        SELECT 1 FROM pg_catalog.generate_series(${BigInt(previous.xid)}, ${BigInt(current.xid) - 1n}) AS x(id)
        WHERE pg_catalog.pg_xact_status(x.id::pg_catalog.text::pg_catalog.xid8) IS DISTINCT FROM 'aborted'
        LIMIT 1
      `);
      if (!result!.rows.length) {
        this.position = current;
        return;
      }
    }
    if (readOnly) throw new NeonError('READ_ONLY', 'This endpoint serves a read-only database');
    const db: Postgres & { saveIncremental?(): Promise<IncrementalImage> } = this.db;
    const image = db.saveIncremental ? await db.saveIncremental() : await checkpoint(db);
    this.version = store.commit(id, this.version, image).id;
    this.position = current;
  }
}

interface Slot {
  compute: Compute;
  timer?: NodeJS.Timeout;
}

const context = new AsyncLocalStorage<{ runtime: Runtime; id: string; active: boolean }>();

export class Runtime {
  readonly endpoints = new Set<() => Promise<void>>();
  readonly #slots = new Map<string, Slot>();
  readonly #tails = new Map<string, Promise<void>>();
  readonly #timeout: number;
  readonly worker: boolean;
  #closing?: Promise<void>;
  constructor(
    readonly store: Store,
    options: NeonOptions,
  ) {
    this.#timeout = options.idleTimeoutMs ?? 300_000;
    if (!Number.isInteger(this.#timeout) || this.#timeout < 0 || this.#timeout > 2_147_483_647) {
      invalid('idleTimeoutMs must be an integer between 0 and 2147483647');
    }
    this.worker = options.worker ?? false;
  }

  get closed() {
    return this.#closing !== undefined;
  }

  state(id: string): 'active' | 'suspended' {
    return this.#slots.has(id) ? 'active' : 'suspended';
  }

  /** Enqueue by immutable branch id. Distinct branches may execute independently. */
  run<T>(id: string, work: () => Promise<T> | T): Promise<T> {
    if (this.closed) return Promise.reject(new NeonError('CLOSED', 'The project is closed'));
    const outer = context.getStore();
    if (outer?.active && outer.runtime === this && this.#tails.has(id)) {
      return Promise.reject(
        new NeonError('REENTRANT', 'Use the transaction handle or finish work on the busy branch first'),
      );
    }
    const task = { runtime: this, id, active: true };
    const prior = this.#tails.get(id) ?? Promise.resolve();
    const result = prior.then(() =>
      context.run(task, async () => {
        try {
          return await work();
        } finally {
          task.active = false;
        }
      }),
    );
    const done = () => {
      if (this.#tails.get(id) === tail) this.#tails.delete(id);
    };
    const tail: Promise<void> = result.then(done, done);
    this.#tails.set(id, tail);
    return result;
  }

  async sweep(): Promise<string[]> {
    if (this.closed) throw new NeonError('CLOSED', 'The project is closed');
    const removed = this.store.sweep(new Set(this.#tails.keys()));
    await Promise.all(removed.map(({ id }) => this.run(id, () => this.suspend(id))));
    return removed.map(({ name }) => name);
  }

  async suspend(id: string): Promise<void> {
    const slot = this.#slots.get(id);
    if (!slot) return;
    clearTimeout(slot.timer);
    this.#slots.delete(id);
    await slot.compute.db.close();
  }

  execute<T>(id: string, work: (db: Postgres) => Promise<T>, rolledBack?: () => boolean): Promise<T> {
    return this.run(id, async () => {
      try {
        const head = this.store.branch(id).head;
        let slot = this.#slots.get(id);
        if (!slot || slot.compute.version !== head) {
          await this.suspend(id);
          slot = { compute: await Compute.open(this.store, id, this.worker) };
          this.#slots.set(id, slot);
        }
        clearTimeout(slot.timer);
        const result = await work(slot.compute.db);
        if (rolledBack?.()) {
          await this.suspend(id);
          return result;
        }
        await slot.compute.finish(this.store, id);
        if (this.#timeout === 0) await this.suspend(id);
        else {
          const timer = setTimeout(() => {
            void this.run(id, async () => {
              if (this.#slots.get(id)?.timer === timer) await this.suspend(id);
            }).catch(() => {});
          }, this.#timeout);
          slot.timer = timer.unref();
        }
        return result;
      } catch (error) {
        // The engine may have committed locally before persistence failed.
        // Only a compute rebuilt from the published head is safe to reuse.
        await this.suspend(id).catch(() => {});
        throw error;
      }
    });
  }

  close(): Promise<void> {
    const outer = context.getStore();
    if (outer?.active && outer.runtime === this) {
      return Promise.reject(new NeonError('REENTRANT', 'Close the project after the operation returns'));
    }
    return (this.#closing ??= (async () => {
      await Promise.all(this.#tails.values());
      await Promise.all(Array.from(this.endpoints, (close) => close()));
      try {
        const results = await Promise.allSettled([...this.#slots.keys()].map((id) => this.suspend(id)));
        for (const result of results) if (result.status === 'rejected') throw result.reason;
      } finally {
        this.store.close();
      }
    })());
  }
}
