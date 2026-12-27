// Run with a local PostgreSQL installation. Both databases are disposable.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Neon } from 'neon-typescript';

const run = promisify(execFile);
const bin = process.env.PG_BINDIR ?? (await run('pg_config', ['--bindir'])).stdout.trim();
const root = await mkdtemp(join(tmpdir(), 'neon-pg-'));
const data = join(root, 'data');
const port = '55459';
const pg = async (tool, args, env = {}) => {
  const { stdout } = await run(join(bin, tool), args, { timeout: 60000, env: { ...process.env, ...env } });
  return stdout.trim();
};
const psql = (host, port, sql, password = '') =>
  pg(
    'psql',
    [
      '-X',
      '-w',
      '-qAt',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      'postgres',
      '-d',
      'postgres',
      '-h',
      host,
      '-p',
      String(port),
      '-c',
      sql,
    ],
    { PGPASSWORD: password, PGCONNECT_TIMEOUT: '10', PGSSLMODE: 'prefer' },
  );

const project = await Neon.open();
let running = false;
try {
  await pg('initdb', ['-D', data, '-U', 'postgres', '-A', 'trust', '--no-locale', '--encoding=UTF8']);
  await appendFile(
    join(data, 'postgresql.conf'),
    "\nlisten_addresses = ''\nport = " +
      port +
      "\nunix_socket_directories = '" +
      root.replaceAll("'", "''") +
      "'\n",
  );
  await pg('pg_ctl', ['-D', data, '-l', join(root, 'log'), '-w', 'start']);
  running = true;
  const endpoint = await project.main.listen();
  const password = new URL(endpoint.url).password;
  const reference = (sql) => psql(root, port, sql);
  const local = (sql) => psql(endpoint.host, endpoint.port, sql, password);
  const workload = [
    `CREATE TABLE orders (
        id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        region text NOT NULL, total numeric(10,2) CHECK(total>=0), extra jsonb
      );
      CREATE INDEX orders_region ON orders(region);
      INSERT INTO orders(region,total,extra) VALUES ('east',5.50,'{"tags":["a"]}'),('west',7.35,'{}'),('east',10.05,NULL) RETURNING id,region,total;`,
    'SELECT region,sum(total),count(*) FROM orders GROUP BY region ORDER BY region',
    `BEGIN; UPDATE orders SET total=total+1 WHERE id=2;
       SAVEPOINT s; DELETE FROM orders; ROLLBACK TO s;
       SELECT id,total FROM orders ORDER BY id; COMMIT`,
    'BEGIN; DELETE FROM orders; ROLLBACK; SELECT count(*) FROM orders',
    `WITH changed AS (UPDATE orders SET total=total*2 WHERE id=3 RETURNING id,total)
       SELECT id,total FROM changed`,
    `SELECT id, row_number() OVER (PARTITION BY region ORDER BY id), sum(total) OVER (ORDER BY id) FROM orders ORDER BY id`,
    `SELECT id,extra->'tags'->>0 FROM orders WHERE extra @> '{"tags":["a"]}'`,
    "SELECT nextval('orders_id_seq'),setval('orders_id_seq',50)",
    "INSERT INTO orders(region,total) VALUES ('south',3.33) RETURNING id",
    'ALTER TABLE orders ADD COLUMN active boolean DEFAULT true; SELECT id,active FROM orders ORDER BY id',
    'COPY (SELECT id,region,total FROM orders ORDER BY id) TO STDOUT WITH (FORMAT csv,HEADER)',
  ];
  for (const sql of workload) {
    const expected = await reference(sql);
    const actual = await local(sql);
    assert.equal(actual, expected, sql);
  }
  const baseline = await reference('select id,region,total from orders order by id');
  const child = await project.main.fork('scratch');
  const wire = await child.listen();
  const scratch = (sql) => psql(wire.host, wire.port, sql, new URL(wire.url).password);
  await scratch('truncate orders');
  assert.equal(await scratch('select count(*) from orders'), '0');
  assert.equal(await local('select id,region,total from orders order by id'), baseline);
  await child.reset();
  assert.equal(await scratch('select id,region,total from orders order by id'), baseline);
  console.log(
    (await pg('postgres', ['--version'])) +
      ' matched ' +
      workload.length +
      ' SQL workloads and branch recovery',
  );
} finally {
  try {
    await project.close();
  } finally {
    if (running) await pg('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
    await rm(root, { recursive: true, force: true });
  }
}
