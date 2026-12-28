import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { deflateRawSync, gunzipSync, inflateRawSync } from 'node:zlib';
import { NeonError } from './errors.js';

// postgres-database saves a PGP1 file directory, padded to 8 bytes, then
// distinct 8 KiB blocks. Keeping the directory separate preserves alignment
// across catalog changes, including a new table inserted early in the pack.
const PAGE = 8192;
const MAGIC = 0x50475031;
const hash = (data: Uint8Array) => createHash('sha256').update(data).digest();
const compress = (data: Uint8Array) => deflateRawSync(data, { level: 1 });

export interface Image {
  bytes: Buffer;
  start: number;
  checksum: Buffer;
}

// Structural typing also supports drivers with the original full-save API.
export interface IncrementalImage {
  header: Uint8Array;
  references: Uint32Array;
  pages: Uint8Array;
}

function directorySize(bytes: Buffer) {
  if (bytes.length < 8 || bytes.readUInt32BE(0) !== MAGIC) {
    throw new NeonError('UNSUPPORTED_FORMAT', 'Expected a PGP1 PostgreSQL checkpoint');
  }
  return Math.ceil((8 + bytes.readUInt32BE(4)) / 8) * 8;
}

// Version 2 authenticates the directory and ordered page IDs together. Each
// page carries its own digest, checked during every reconstruction.
function manifest(header: Uint8Array, blocks: Buffer) {
  return Buffer.concat([Buffer.from([2]), createHash('sha256').update(header).update(blocks).digest()]);
}

export function unpack(saved: Uint8Array): Image {
  const bytes =
    saved[0] === 0x1f && saved[1] === 0x8b
      ? gunzipSync(saved)
      : Buffer.from(saved.buffer, saved.byteOffset, saved.byteLength);
  const start = directorySize(bytes);
  if (start > bytes.length || (bytes.length - start) % PAGE !== 0) {
    throw new NeonError('CORRUPT_STORAGE', 'Incomplete PostgreSQL checkpoint');
  }
  return { bytes, start, checksum: hash(bytes) };
}

export const pageSchema = `
  CREATE TABLE pages (
    id INTEGER PRIMARY KEY, digest BLOB NOT NULL UNIQUE, data BLOB NOT NULL
  ) STRICT;
  CREATE TABLE images (
    id INTEGER PRIMARY KEY, checksum BLOB NOT NULL UNIQUE, bytes INTEGER NOT NULL,
    header BLOB NOT NULL, blocks BLOB NOT NULL
  ) STRICT;
`;

function pageMap(blocks: Uint8Array): Buffer {
  const refs = Buffer.from(blocks.buffer, blocks.byteOffset, blocks.byteLength);
  if (refs.length % 4 !== 0) throw new NeonError('CORRUPT_STORAGE', 'Invalid page map');
  return refs;
}

export class Pages {
  constructor(private readonly db: DatabaseSync) {}

  /** Called inside the same SQLite transaction that publishes a head. */
  put(image: Image | IncrementalImage, previous?: number): number {
    const delta = 'references' in image;
    const header = delta
      ? Buffer.from(image.header.buffer, image.header.byteOffset, image.header.byteLength)
      : image.bytes.subarray(0, image.start);
    const pages = delta ? image.pages : image.bytes.subarray(image.start);
    const count = delta ? image.references.length : pages.length / PAGE;
    if (directorySize(header) !== header.length || pages.length % PAGE) {
      throw new NeonError('CORRUPT_STORAGE', 'Incomplete PostgreSQL checkpoint');
    }
    let base: Buffer | undefined;
    if (delta) {
      const row = this.db
        .prepare('SELECT blocks FROM images JOIN versions ON versions.image=images.id WHERE versions.id=?')
        .get(previous!);
      if (!row) throw new NeonError('CORRUPT_STORAGE', 'Missing base checkpoint');
      base = pageMap(row.blocks as Uint8Array);
    }
    const find = this.db.prepare('SELECT id FROM pages WHERE digest=?');
    const add = this.db.prepare('INSERT INTO pages(digest,data) VALUES(?,?)');
    const blocks = Buffer.allocUnsafe(count * 4);
    let offset = 0;
    for (let i = 0; i < count; i++) {
      const ref = delta ? image.references[i]! : 0;
      if (ref) {
        if (!base || ref > base.length / 4) throw new NeonError('CORRUPT_STORAGE', 'Unknown checkpoint page');
        blocks.writeUInt32LE(base.readUInt32LE((ref - 1) * 4), i * 4);
      } else {
        const page = pages.subarray(offset, offset + PAGE);
        if (page.length !== PAGE) throw new NeonError('CORRUPT_STORAGE', 'Missing changed page');
        offset += PAGE;
        const digest = hash(page);
        const id = find.get(digest)?.id ?? add.run(digest, compress(page)).lastInsertRowid;
        blocks.writeUInt32LE(Number(id), i * 4);
      }
    }
    if (offset !== pages.length) throw new NeonError('CORRUPT_STORAGE', 'Unexpected checkpoint pages');
    const checksum = delta ? manifest(header, blocks) : image.checksum;
    const old = this.db.prepare('SELECT id FROM images WHERE checksum=?').get(checksum);
    if (old) return Number(old.id);
    if (delta && this.db.prepare('PRAGMA user_version').get()!.user_version === 1) {
      this.db.exec('PRAGMA user_version = 2');
    }
    return Number(
      this.db
        .prepare('INSERT INTO images(checksum,bytes,header,blocks) VALUES(?,?,?,?)')
        .run(checksum, header.length + count * PAGE, compress(header), blocks).lastInsertRowid,
    );
  }

  get(image: number, checkDigests = false): Buffer {
    try {
      const row = this.db.prepare('SELECT * FROM images WHERE id=?').get(image);
      if (!row) throw new Error('Missing image');
      const refs = pageMap(row.blocks as Uint8Array);
      const size = Number(row.bytes);
      const start = size - (refs.length / 4) * PAGE;
      const header = inflateRawSync(row.header as Uint8Array, { maxOutputLength: start });
      if (header.length !== start) throw new Error('Incomplete header');
      const checksum = row.checksum as Uint8Array;
      const incremental = checksum.length === 33;
      if (incremental) {
        if (!manifest(header, refs).equals(checksum)) throw new Error('Manifest checksum mismatch');
        checkDigests = true;
      }
      const bytes = Buffer.allocUnsafe(size);
      header.copy(bytes);
      const find = this.db.prepare(
        checkDigests ? 'SELECT data,digest FROM pages WHERE id=?' : 'SELECT data FROM pages WHERE id=?',
      );
      for (let at = 0, dest = start; at < refs.length; at += 4, dest += PAGE) {
        const id = refs.readUInt32LE(at);
        const page = find.get(id);
        if (!page) throw new Error('Missing page ' + id);
        const data = inflateRawSync(page.data as Uint8Array, { maxOutputLength: PAGE });
        if (data.length !== PAGE) throw new Error('Incomplete page ' + id);
        if (checkDigests && !hash(data).equals(page.digest as Uint8Array))
          throw new Error('Page digest mismatch for ' + id);
        data.copy(bytes, dest);
      }
      if (!incremental && !hash(bytes).equals(checksum)) throw new Error('Checksum mismatch');
      return bytes;
    } catch (cause) {
      throw new NeonError('CORRUPT_STORAGE', 'Failed to reconstruct database image ' + image, { cause });
    }
  }

  collect(): void {
    this.db.exec(`
      DELETE FROM images WHERE id NOT IN (SELECT image FROM versions);
      CREATE TEMP TABLE live_pages (id INTEGER PRIMARY KEY);
    `);
    const add = this.db.prepare('INSERT INTO live_pages VALUES(?)');
    const seen = new Set<number>();
    const batch = this.db.prepare('SELECT id,blocks FROM images WHERE id>? ORDER BY id LIMIT 128');
    let cursor = 0;
    for (;;) {
      const rows = batch.all(cursor);
      if (!rows.length) break;
      for (const row of rows) {
        cursor = Number(row.id);
        const refs = pageMap(row.blocks as Uint8Array);
        for (let at = 0; at < refs.length; at += 4) {
          const id = refs.readUInt32LE(at);
          if (!seen.has(id)) {
            add.run(id);
            seen.add(id);
          }
        }
      }
    }
    this.db.exec('DELETE FROM pages WHERE id NOT IN (SELECT id FROM live_pages); DROP TABLE live_pages');
  }
}
