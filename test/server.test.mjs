import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { project, rows, code } from './helpers.mjs';

async function connect(t, endpoint) {
  // Each connection starts a database and restores the requested branch image.
  const client = new pg.Client({ connectionString: endpoint.url, connectionTimeoutMillis: 30_000 });
  client.on('error', () => {});
  await client.connect();
  t.after(() => client.end());
  return client;
}

test('wire sessions publish commits only, preserve plans, and isolate parent and child', async (t) => {
  const db = await project(t);
  await db.main.exec('create table x(v integer primary key)');
  const branch = await db.main.fork('preview');
  const endpoint = await branch.listen();
  assert.equal(endpoint.host, '127.0.0.1');
  const pgClient = await connect(t, endpoint);
  const first = branch.head;
  await pgClient.query('begin');
  await pgClient.query('insert into x values ($1)', [5]);
  assert.deepEqual(await rows(branch, 'select * from x'), []);
  assert.equal(branch.head, first);
  await pgClient.query('rollback');
  assert.equal(branch.head, first);
  await pgClient.query('begin');
  await pgClient.query('insert into x values ($1)', [12]);
  await pgClient.query('commit');
  const head = branch.head;
  assert.notEqual(head, first);
  assert.deepEqual(await rows(branch, 'select * from x'), [{ v: 12 }]);
  assert.deepEqual(await rows(db.main, 'select * from x'), []);
  const query = { name: 'plus', text: 'select v+$1 as n from x' };
  for (const n of [1, 3])
    assert.deepEqual((await pgClient.query({ ...query, values: [n] })).rows, [{ n: 12 + n }]);
  await assert.rejects(pgClient.query('insert into x values (12)'), { code: '23505' });
  assert.deepEqual((await pgClient.query('select * from x')).rows, [{ v: 12 }]);
  assert.equal(branch.head, head);
  const end = new Promise((resolve) => pgClient.once('end', resolve));
  await endpoint.close();
  await end;
  await endpoint.close();
});

test('a conflicting branch write rejects a pending wire commit', async (t) => {
  const db = await project(t);
  await db.main.exec('create table x(v integer)');
  const client = await connect(t, await db.main.listen());
  await client.query('begin');
  await client.query('insert into x values (10)');
  await db.main.query('insert into x values (20)');
  await assert.rejects(client.query('commit'), { code: '40001' });
  assert.deepEqual(await rows(db.main, 'select * from x'), [{ v: 20 }]);
});

test('loopback authentication, endpoint options and session limits', async (t) => {
  const db = await project(t);
  const b = db.main;
  for (const config of [{ port: -1 }, { port: 65536 }, { password: '' }, { maxConnections: 0 }]) {
    await assert.rejects(b.listen(config), code('INVALID_ARGUMENT'));
  }
  const endpoint = await b.listen({ password: 'local-example', maxConnections: 1 });
  await assert.rejects(b.listen({ port: endpoint.port }), { code: 'EADDRINUSE' });
  const wrong = new pg.Client({
    host: endpoint.host,
    port: endpoint.port,
    database: 'postgres',
    user: 'postgres',
    password: 'incorrect',
  });
  await assert.rejects(wrong.connect(), { code: '28P01' });
  await wrong.end();
  const client = await connect(t, endpoint);
  const extra = new pg.Client({ connectionString: endpoint.url });
  await assert.rejects(extra.connect(), { code: '53300' });
  await extra.end();
  await client.query('begin');
  await client.query('create table unfinished(x int)');
  const ended = new Promise((resolve) => client.once('end', resolve));
  await db.close();
  await ended;
  assert.equal(db.closed, true);
});

test('time travel endpoint pins a version and read-only sessions cannot publish', async (t) => {
  const db = await project(t);
  const b = db.main;
  await b.exec('create table t(n int); insert into t values(1)');
  await b.snapshot('start');
  const historical = await b.listen({ at: { snapshot: 'start' } });
  const replica = await b.listen({ readOnly: true });
  await b.query('insert into t values (2)');
  const head = b.head;
  const client = await connect(t, historical);
  const reader = await connect(t, replica);
  assert.deepEqual((await client.query('select * from t')).rows, [{ n: 1 }]);
  assert.deepEqual((await reader.query('select * from t order by n')).rows, [{ n: 1 }, { n: 2 }]);
  await assert.rejects(reader.query('delete from t'), { code: '25006' });
  await assert.rejects(client.query('update t set n=3'), { code: '25006' });
  await reader.query('SET default_transaction_read_only=off');
  await assert.rejects(reader.query('delete from t'), { code: '25006' });
  assert.equal(b.head, head);
  assert.deepEqual(await rows(b, 'select * from t order by n'), [{ n: 1 }, { n: 2 }]);
});

test(
  'worker COPY receives multiple frames before publishing a single branch revision',
  { timeout: 90000 },
  async (t) => {
    const { Postgres } = await import('postgres-database');
    if (!('protocolWithInput' in Postgres.prototype))
      return t.skip('requires postgres-database with interactive COPY');
    const db = await project(t, 'memory://', { worker: true });
    await db.main.exec('create table payments (id bigint primary key, label text)');
    const branch = await db.main.fork('trial');
    const client = await connect(t, await branch.listen());
    function copy(chunks) {
      return new Promise((resolve, reject) => {
        const query = new pg.Query('COPY payments FROM STDIN', (err, result) =>
          err ? reject(err) : resolve(result),
        );
        query.handleCopyInResponse = (connection) => {
          for (const bytes of chunks) connection.sendCopyFromChunk(bytes);
          connection.endCopyFrom();
        };
        client.query(query);
      });
    }
    const heading = Buffer.from('9007199254740993\tGrüße\n');
    const body = 'a'.repeat(200000);
    const before = branch.head;
    const result = await copy([
      heading.subarray(0, 20),
      heading.subarray(20),
      Buffer.from('2\t' + body + '\n'),
    ]);
    assert.equal(result.rowCount, 2);
    assert.notEqual(branch.head, before);
    const published = branch.head;
    await client.query('begin');
    await copy([Buffer.from('3\trollback\n')]);
    await client.query('rollback');
    await assert.rejects(copy([Buffer.from('2\tduplicate\n')]), { code: '23505' });
    await assert.rejects(
      copy([Buffer.from('invalid\tid\n'), Buffer.from('4\talready sent\n')]),
      { code: '22P02' },
    );
    assert.equal(branch.head, published);
    assert.equal((await client.query('select count(*)::int as n from payments')).rows[0].n, 2);
    assert.deepEqual(await rows(branch, 'select id::text, label from payments order by id desc'), [
      { id: '9007199254740993', label: 'Grüße' },
      { id: '2', label: body },
    ]);
    assert.deepEqual(await rows(db.main, 'select * from payments'), []);
    const tags = [];
    client.connection.on('commandComplete', (msg) => tags.push(msg.text));
    await assert.rejects(
      client.query("BEGIN; INSERT INTO payments VALUES (3, 'third'); COMMIT; COPY payments FROM STDIN"),
      { code: '0A000' },
    );
    assert.deepEqual(tags, []);
    assert.equal(branch.head, published);
    assert.deepEqual(await rows(branch, 'select id::text from payments order by id desc'), [
      { id: '9007199254740993' },
      { id: '2' },
    ]);
  },
);
