import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { invalid, millis, NeonError, positive, validName } from './errors.js';
import { type Image, type IncrementalImage, Pages, pageSchema } from './pages.js';
import type {
  BranchInfo,
  BranchOptions,
  HistoryOptions,
  Point,
  PruneResult,
  Snapshot,
  StorageStats,
  Version,
} from './types.js';

type Row = Record<string, SQLOutputValue>;
const schema = `
  PRAGMA application_id = 1313165134;
  PRAGMA user_version = 1;
  ${pageSchema}
  CREATE TABLE branches (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, parent TEXT REFERENCES branches(id),
    fork INTEGER, head INTEGER REFERENCES versions(id) DEFERRABLE INITIALLY DEFERRED,
    created INTEGER NOT NULL, cutoff INTEGER NOT NULL, expires INTEGER, protected INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX children ON branches(parent);
  CREATE TABLE versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, branch TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, created INTEGER NOT NULL, image INTEGER NOT NULL REFERENCES images(id), source INTEGER
  ) STRICT;
  CREATE INDEX timeline ON versions(branch,created,id);
  CREATE INDEX history ON versions(branch,id);
  CREATE TABLE snapshots (
    branch TEXT NOT NULL REFERENCES branches(id), name TEXT NOT NULL, created INTEGER NOT NULL,
    version INTEGER NOT NULL REFERENCES versions(id), PRIMARY KEY (branch,name)
  ) STRICT;
  CREATE INDEX pinned ON snapshots(version);
`;

const branchSelect = `
  SELECT b.*, p.name AS parentName FROM branches b LEFT JOIN branches p ON b.parent=p.id
`;

function info(row: Row): BranchInfo {
  return {
    id: String(row.id),
    name: String(row.name),
    parent: row.parentName as string | null,
    parentVersion: row.fork as number | null,
    head: Number(row.head),
    createdAt: new Date(Number(row.created)),
    retainedFrom: new Date(Number(row.cutoff)),
    expiresAt: row.expires === null ? null : new Date(Number(row.expires)),
    protected: Boolean(row.protected),
  };
}

function version(row: Row): Version {
  return {
    id: Number(row.id),
    createdAt: new Date(Number(row.created)),
    kind: row.kind as Version['kind'],
    sourceVersion: row.source as number | null,
  };
}

function snapshot(row: Row): Snapshot {
  return { name: String(row.name), createdAt: new Date(Number(row.created)), version: Number(row.version) };
}

function guard(branch: BranchInfo) {
  if (branch.protected) throw new NeonError('PROTECTED', 'Unprotect branch ' + branch.name + ' first');
}

function checkHead(branch: BranchInfo, expected: number) {
  if (branch.head !== positive(expected)) {
    throw new NeonError(
      'CONFLICT',
      'Branch ' + branch.name + ' moved from version ' + expected + ' to ' + branch.head,
    );
  }
}

function expiration(date?: Date | null) {
  if (date == null) return null;
  if (millis(date) <= Date.now()) invalid('Choose a future expiration date');
  return millis(date);
}

export class Store {
  readonly #db: DatabaseSync;
  readonly #pages: Pages;
  #closed = false;

  constructor(directory: string) {
    const memory = directory === 'memory://';
    if (!memory) {
      if (!directory.trim() || directory.includes('://'))
        invalid('Choose a local project directory or memory://');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    this.#db = new DatabaseSync(memory ? ':memory:' : resolve(directory, 'neon.sqlite'));
    this.#pages = new Pages(this.#db);
    try {
      this.#db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL');
      this.#transaction(() => {
        const id = this.#db.prepare('PRAGMA application_id').get()!.application_id;
        const format = this.#db.prepare('PRAGMA user_version').get()!.user_version;
        if (id === 0 && format === 0 && !this.#db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
          this.#db.exec(schema);
        } else if (id !== 1313165134 || (format !== 1 && format !== 2)) {
          throw new NeonError('UNSUPPORTED_FORMAT', 'Expected a neon-typescript v1 or v2 project');
        }
      });
      if (!memory) this.#db.exec('PRAGMA journal_mode=WAL');
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() {
    if (!this.#closed) this.#db.close();
    this.#closed = true;
  }

  get #sql() {
    if (this.#closed) throw new NeonError('CLOSED', 'The project is closed');
    return this.#db;
  }

  // No user callbacks, PostgreSQL work or awaits inside these transactions.
  #transaction<T>(fn: () => T, read = false): T {
    const db = this.#sql;
    db.exec(read ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* SQLite already rolled back. */
      }
      throw error;
    }
  }

  get initialized(): boolean {
    return !!this.#sql.prepare('SELECT 1 FROM branches LIMIT 1').get();
  }

  initialize(image: Image, imported: boolean) {
    this.#transaction(() => {
      if (this.initialized) {
        if (imported) throw new NeonError('EXISTS', 'Choose an empty project to load a database');
        return;
      }
      const now = Date.now();
      const id = randomUUID();
      this.#db
        .prepare("INSERT INTO branches(id,name,created,cutoff,protected) VALUES(?,'main',?,?,0)")
        .run(id, now, now);
      this.#publish(id, imported ? 'import' : 'init', this.#pages.put(image), null, now);
    });
  }

  list(): BranchInfo[] {
    return this.#sql
      .prepare(branchSelect + ' ORDER BY b.created, b.rowid')
      .all()
      .map(info);
  }

  byName(name: string): BranchInfo {
    const row = this.#sql.prepare(branchSelect + ' WHERE b.name=?').get(validName(name));
    if (!row) throw new NeonError('NOT_FOUND', 'Unknown branch ' + name);
    return info(row);
  }

  branch(id: string): BranchInfo {
    const row = this.#sql.prepare(branchSelect + ' WHERE b.id=?').get(id);
    if (!row) throw new NeonError('NOT_FOUND', 'This branch was deleted');
    return info(row);
  }

  #available(name: string) {
    if (this.#db.prepare('SELECT 1 FROM branches WHERE name=?').get(validName(name))) {
      throw new NeonError('EXISTS', 'Branch ' + name + ' already exists');
    }
  }

  #publish(
    id: string,
    kind: Version['kind'],
    image: number,
    source: number | null,
    time = Date.now(),
  ): Version {
    // A wall clock adjustment must never invert the order of a branch's history.
    const row = this.#db
      .prepare(
        `
      INSERT INTO versions(branch,kind,image,source,created)
      VALUES(?,?,?,?,max(?,coalesce((SELECT created FROM versions WHERE branch=? ORDER BY id DESC LIMIT 1),0)))
      RETURNING *
    `,
      )
      .get(id, kind, image, source, time, id)!;
    this.#db.prepare('UPDATE branches SET head=? WHERE id=?').run(Number(row.id), id);
    return version(row);
  }

  #resolve(branch: BranchInfo, at?: Point): Row {
    let row;
    if (at instanceof Date) {
      const when = millis(at);
      if (when > Date.now()) invalid('Choose a recovery time in the past');
      if (when >= branch.retainedFrom.getTime()) {
        row = this.#db
          .prepare(
            `
          SELECT * FROM versions WHERE branch=? AND created<=? ORDER BY created DESC,id DESC LIMIT 1
        `,
          )
          .get(branch.id, when);
      }
    } else if (at !== null && typeof at === 'object') {
      row = this.#db
        .prepare(
          `
        SELECT v.* FROM snapshots s JOIN versions v ON v.id=s.version WHERE s.branch=? AND s.name=?
      `,
        )
        .get(branch.id, validName(at.snapshot));
    } else {
      row = this.#db
        .prepare('SELECT * FROM versions WHERE branch=? AND id=?')
        .get(branch.id, at === undefined ? branch.head : positive(at));
    }
    if (!row)
      throw new NeonError(
        'HISTORY_UNAVAILABLE',
        'Choose a retained version, time or snapshot on ' + branch.name,
      );
    return row;
  }

  point(id: string, at?: Point): Version {
    return this.#transaction(() => version(this.#resolve(this.branch(id), at)), true);
  }

  history(id: string, options: HistoryOptions): Version[] {
    this.branch(id);
    return this.#sql
      .prepare('SELECT * FROM versions WHERE branch=? AND id<? ORDER BY id DESC LIMIT ?')
      .all(id, positive(options.before ?? Number.MAX_SAFE_INTEGER), positive(options.limit ?? 100))
      .map(version);
  }

  load(id: string, at?: Point): { version: number; bytes: Buffer } {
    return this.#transaction(() => {
      const row = this.#resolve(this.branch(id), at);
      return { version: Number(row.id), bytes: this.#pages.get(Number(row.image)) };
    }, true);
  }

  commit(id: string, expected: number, image: Image | IncrementalImage): Version {
    return this.#transaction(() => {
      checkHead(this.branch(id), expected);
      return this.#publish(id, 'commit', this.#pages.put(image, expected), null);
    });
  }

  fork(parentId: string, name: string, options: BranchOptions): string {
    return this.#transaction(() => {
      this.#available(name);
      const point = this.#resolve(this.branch(parentId), options.at);
      const expires = expiration(options.expiresAt);
      if (options.protected && expires !== null) invalid('Choose either expiration or protection');
      const id = randomUUID();
      const now = Date.now();
      this.#db
        .prepare(
          `
        INSERT INTO branches(id,name,parent,fork,created,cutoff,expires,protected) VALUES(?,?,?,?,?,?,?,?)
      `,
        )
        .run(id, name, parentId, Number(point.id), now, now, expires, options.protected ? 1 : 0);
      this.#publish(id, 'fork', Number(point.image), Number(point.id), now);
      return id;
    });
  }

  restore(
    id: string,
    from: string | undefined,
    at: Point | undefined,
    ifHead: number | undefined,
    reset: boolean,
  ): Version {
    return this.#transaction(() => {
      const target = this.branch(id);
      guard(target);
      if (ifHead !== undefined) checkHead(target, ifHead);
      const origin = reset ? target.parent : from;
      if (origin === null) invalid('Reset requires a parent branch');
      const source = origin === undefined ? target : this.byName(origin);
      const row = this.#resolve(source, at);
      const next = this.#publish(id, reset ? 'reset' : 'restore', Number(row.image), Number(row.id));
      if (reset) this.#db.prepare('UPDATE branches SET fork=? WHERE id=?').run(source.head, id);
      return next;
    });
  }

  rename(id: string, name: string): void {
    this.#transaction(() => {
      const current = this.branch(id);
      guard(current);
      if (current.name === 'main') throw new NeonError('PROTECTED', 'The main branch keeps its name');
      this.#available(name);
      this.#db.prepare('UPDATE branches SET name=? WHERE id=?').run(name, id);
    });
  }

  protect(id: string, value: boolean): void {
    this.#transaction(() => {
      const current = this.branch(id);
      if (typeof value !== 'boolean') invalid('Choose true or false for protection');
      if (value && current.expiresAt) invalid('Clear the expiration before protecting this branch');
      this.#db.prepare('UPDATE branches SET protected=? WHERE id=?').run(value ? 1 : 0, id);
    });
  }

  expire(id: string, date: Date | null): void {
    this.#transaction(() => {
      const current = this.branch(id);
      guard(current);
      if (current.name === 'main') throw new NeonError('PROTECTED', 'The main branch stays available');
      this.#db.prepare('UPDATE branches SET expires=? WHERE id=?').run(expiration(date), id);
    });
  }

  detach(id: string): void {
    this.#transaction(() => {
      const branch = this.branch(id);
      guard(branch);
      if (!branch.parent) invalid('This branch already has independent history');
      this.#db.prepare('UPDATE branches SET parent=NULL,fork=NULL WHERE id=?').run(id);
    });
  }

  delete(id: string) {
    this.#transaction(() => {
      const target = this.branch(id);
      guard(target);
      if (target.name === 'main') throw new NeonError('PROTECTED', 'The main branch stays available');
      if (this.#db.prepare('SELECT 1 FROM branches WHERE parent=?').get(id)) {
        throw new NeonError('HAS_CHILDREN', 'Detach or remove child branches first');
      }
      if (this.#db.prepare('SELECT 1 FROM snapshots WHERE branch=?').get(id)) {
        throw new NeonError('HAS_SNAPSHOTS', 'Remove the named snapshots first');
      }
      this.#db.prepare('DELETE FROM branches WHERE id=?').run(id);
    });
  }

  sweep(busy: ReadonlySet<string>): { id: string; name: string }[] {
    return this.#transaction(() => {
      const removed: { id: string; name: string }[] = [];
      const now = Date.now();
      const expired = this.#db.prepare(`
        SELECT id,name FROM branches WHERE expires<=? AND protected=0
        AND id NOT IN (SELECT parent FROM branches WHERE parent IS NOT NULL)
        AND id NOT IN (SELECT branch FROM snapshots)
      `);
      const drop = this.#db.prepare('DELETE FROM branches WHERE id=?');
      for (;;) {
        const leaves = expired.all(now).filter((row) => !busy.has(String(row.id)));
        if (!leaves.length) return removed;
        for (const row of leaves) {
          drop.run(String(row.id));
          removed.push({ id: String(row.id), name: String(row.name) });
        }
      }
    });
  }

  snapshot(id: string, name: string, at?: Point): Snapshot {
    return this.#transaction(() => {
      const point = this.#resolve(this.branch(id), at);
      const row = this.#db
        .prepare(
          `
        INSERT INTO snapshots(branch,name,version,created) VALUES(?,?,?,?) ON CONFLICT DO NOTHING RETURNING *
      `,
        )
        .get(id, validName(name), Number(point.id), Date.now());
      if (!row) throw new NeonError('EXISTS', 'Snapshot ' + name + ' already exists');
      return snapshot(row);
    });
  }

  snapshots(id: string): Snapshot[] {
    this.branch(id);
    return this.#sql
      .prepare('SELECT * FROM snapshots WHERE branch=? ORDER BY created,rowid')
      .all(id)
      .map(snapshot);
  }

  dropSnapshot(id: string, name: string): void {
    this.#transaction(() => {
      guard(this.branch(id));
      if (
        !this.#db.prepare('DELETE FROM snapshots WHERE branch=? AND name=?').run(id, validName(name)).changes
      ) {
        throw new NeonError('NOT_FOUND', 'Unknown snapshot ' + name);
      }
    });
  }

  stats(): StorageStats {
    const row = this.#sql
      .prepare(
        `
      SELECT (SELECT count(*) FROM branches) branches, (SELECT count(*) FROM versions) versions,
        (SELECT count(*) FROM snapshots) snapshots, (SELECT count(*) FROM images) images,
        (SELECT count(*) FROM pages) pages,
        (SELECT coalesce(sum(length(data)),0) FROM pages) +
        (SELECT coalesce(sum(length(header)+length(blocks)),0) FROM images) storedBytes,
        (SELECT coalesce(sum(i.bytes),0) FROM versions v JOIN images i ON i.id=v.image) logicalBytes
    `,
      )
      .get()!;
    return {
      branches: Number(row.branches),
      versions: Number(row.versions),
      snapshots: Number(row.snapshots),
      images: Number(row.images),
      pages: Number(row.pages),
      storedBytes: Number(row.storedBytes),
      logicalBytes: Number(row.logicalBytes),
    };
  }

  prune(before?: Date): PruneResult {
    return this.#transaction(() => {
      const start = this.stats();
      if (before !== undefined) {
        const cutoff = millis(before);
        if (cutoff > Date.now()) invalid('Choose a retention cutoff in the past');
        // Keep the point active at the cutoff, even if its commit is older.
        this.#db
          .prepare(
            `
          DELETE FROM versions WHERE created<? AND id NOT IN (SELECT version FROM snapshots)
          AND id NOT IN (SELECT max(id) FROM versions WHERE created<=? GROUP BY branch)
          AND branch IN (SELECT id FROM branches WHERE protected=0)
        `,
          )
          .run(cutoff, cutoff);
        this.#db.prepare('UPDATE branches SET cutoff=max(cutoff,?) WHERE protected=0').run(cutoff);
      }
      this.#pages.collect();
      const end = this.stats();
      return {
        versionsRemoved: start.versions - end.versions,
        imagesRemoved: start.images - end.images,
        pagesRemoved: start.pages - end.pages,
        bytesReclaimed: start.storedBytes - end.storedBytes,
      };
    });
  }

  verify(): StorageStats {
    return this.#transaction(() => {
      const ok = this.#db.prepare('PRAGMA integrity_check').get()?.integrity_check;
      if (
        ok !== 'ok' ||
        this.#db.prepare('PRAGMA foreign_key_check').get() ||
        this.#db
          .prepare('SELECT 1 FROM snapshots s JOIN versions v ON s.version=v.id WHERE s.branch<>v.branch')
          .get() ||
        this.#db
          .prepare(
            'SELECT 1 FROM branches b WHERE head IS NOT (SELECT max(id) FROM versions WHERE branch=b.id) OR head IS NULL',
          )
          .get()
      ) {
        throw new NeonError('CORRUPT_STORAGE', 'Project metadata failed its integrity check');
      }
      for (const row of this.#db.prepare('SELECT id FROM images').all())
        this.#pages.get(Number(row.id), true);
      return this.stats();
    }, true);
  }
}
