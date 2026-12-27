/** A branch-local recovery point. A date includes all versions through that millisecond. */
export type Point = number | Date | { snapshot: string };

export interface ExportOptions {
  /** Gzip by default. Use 'none' for a raw checkpoint ready for local transfer. */
  compression?: 'gzip' | 'none';
}

export interface NeonOptions {
  /** Seed a new project with an export from a trusted branch or Postgres.save(). */
  load?: Uint8Array;
  /** Milliseconds of inactivity before releasing compute. Zero suspends after each call. */
  idleTimeoutMs?: number;
  /** Run PostgreSQL in worker threads for in-flight query cancellation. */
  worker?: boolean;
}

export interface BranchOptions {
  from?: string;
  at?: Point;
  expiresAt?: Date;
  protected?: boolean;
}

export interface BranchInfo {
  id: string;
  name: string;
  parent: string | null;
  parentVersion: number | null;
  head: number;
  createdAt: Date;
  retainedFrom: Date;
  expiresAt: Date | null;
  protected: boolean;
}

export interface Version {
  id: number;
  kind: 'init' | 'import' | 'fork' | 'commit' | 'restore' | 'reset';
  createdAt: Date;
  sourceVersion: number | null;
}

export interface Snapshot {
  name: string;
  version: number;
  createdAt: Date;
}

export interface HistoryOptions {
  /** Exclusive version cursor for paging from newest to oldest. */
  before?: number;
  limit?: number;
}

export interface RestoreOptions {
  /** Use a point on this branch as the source. Defaults to the target branch. */
  from?: string;
  /** Abort if another writer has moved the target. */
  ifHead?: number;
}

export interface StorageStats {
  branches: number;
  versions: number;
  snapshots: number;
  images: number;
  pages: number;
  /** Compressed page payloads and image manifests, in bytes. */
  storedBytes: number;
  /** Total reconstructed bytes across all retained versions, including shared versions. */
  logicalBytes: number;
}

export interface PruneResult {
  versionsRemoved: number;
  imagesRemoved: number;
  pagesRemoved: number;
  bytesReclaimed: number;
}
