import {
  Neon,
  type Branch,
  type ExportOptions,
  type Point,
  type Version,
  type Result,
  type Transaction,
  isNeonError,
  diffSchemas,
  sql,
} from 'neon-typescript';
import { isNeonError as guard } from 'neon-typescript/errors';

interface User {
  id: number;
  name: string;
}

export async function check(input: Uint8Array, time: Date, err: unknown) {
  await using db = await Neon.open('memory://', { load: input });
  const branch: Branch = await db.createBranch('dev', { from: 'main', at: time });
  const insert: Result<User> = await branch.query<User>(
    sql`insert into users values (${1},${'Ada'}) returning *`,
  );
  const row: User | undefined = insert.rows[0];
  const restorePoint: Point = { snapshot: 'greeting' };
  await branch.snapshot(restorePoint.snapshot);
  const options: ExportOptions = { compression: 'none' };
  const checkpoint: Uint8Array = await branch.export(restorePoint, options);
  // @ts-expect-error Checkpoint exports support gzip and raw bytes.
  await branch.export(undefined, { compression: 'zip' });
  const read = await branch.readAt(restorePoint, async (tx: Transaction) =>
    tx.query<User>('select * from users'),
  );
  const changed = await diffSchemas(db.main, branch);
  const restore: Version = await branch.restore(restorePoint, { ifHead: branch.head });
  await using endpoint = await branch.listen({ port: 0 });
  if (guard(err, 'CONFLICT')) {
    const code: 'CONFLICT' = err.code;
    return code;
  }
  if (isNeonError(err)) return err.code;
  // @ts-expect-error SQL parameters are ordered.
  await branch.query('select $1', { one: 1 });
  // @ts-expect-error A timestamp is a Date, and a recovery version is a number.
  await branch.restore('today');
  // @ts-expect-error Error codes are a closed set.
  guard(err, 'network');
  return { row, read, changed, restore, checkpoint, endpoint: endpoint.url };
}
