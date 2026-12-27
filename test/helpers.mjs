import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Neon, isNeonError } from 'neon-typescript';

export async function folder(t) {
  const path = await mkdtemp(join(tmpdir(), 'neon-typescript-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

export async function project(t, directory, options) {
  const db = await Neon.open(directory, options);
  t.after(() => db.close());
  return db;
}

export const code = (expected) => (error) => isNeonError(error, expected);
export const rows = async (branch, sql, ...params) => (await branch.query(sql, params)).rows;
