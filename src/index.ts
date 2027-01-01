import { Branch } from './branch.js';
import { Runtime, seed } from './compute.js';
import { NeonError } from './errors.js';
import { Store } from './store.js';
import type { BranchInfo, BranchOptions, NeonOptions, PruneResult, StorageStats } from './types.js';

export { Branch } from './branch.js';
export { NeonError, isNeonError, DatabaseError, type NeonErrorCode } from './errors.js';
export type * from './types.js';
export { identifier, join, quoteIdentifier, quoteLiteral, raw, sql, Sql, types } from 'postgres-database';
export type { Field, QueryOptions, Result, Row, Transaction, TransactionOptions } from 'postgres-database';

export class Neon {
  readonly #runtime: Runtime;
  private constructor(runtime: Runtime) {
    this.#runtime = runtime;
  }

  static async open(directory = 'memory://', options: NeonOptions = {}): Promise<Neon> {
    const store = new Store(directory);
    try {
      const runtime = new Runtime(store, options);
      if (!store.initialized) store.initialize(await seed(options.load), options.load !== undefined);
      else if (options.load !== undefined)
        throw new NeonError('EXISTS', 'Choose an empty project to load a database');
      return new Neon(runtime);
    } catch (error) {
      store.close();
      throw error;
    }
  }

  get closed(): boolean {
    return this.#runtime.closed;
  }
  get main(): Branch {
    return this.branch('main');
  }

  branch(name: string): Branch {
    return Branch.attach(this.#runtime, this.#runtime.store.byName(name).id);
  }
  listBranches(): BranchInfo[] {
    return this.#runtime.store.list();
  }

  async createBranch(name: string, options: BranchOptions = {}): Promise<Branch> {
    return this.branch(options.from ?? 'main').fork(name, options);
  }

  async deleteBranch(name: string): Promise<void> {
    await this.branch(name).delete();
  }

  /** Remove expired leaves. Snapshots and descendants keep their branches alive. */
  sweep(): Promise<string[]> {
    return this.#runtime.sweep();
  }

  /** Collect unreachable pages. Pass a cutoff to also expire older branch history. */
  prune(before?: Date): PruneResult {
    return this.#runtime.store.prune(before);
  }

  stats(): StorageStats {
    return this.#runtime.store.stats();
  }
  verify(): StorageStats {
    return this.#runtime.store.verify();
  }
  close(): Promise<void> {
    return this.#runtime.close();
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
export { schema, diffSchemas, type SchemaDiff, type SchemaObject, type SchemaDiffOptions } from './schema.js';
export type { Endpoint, ListenOptions } from './server.js';
