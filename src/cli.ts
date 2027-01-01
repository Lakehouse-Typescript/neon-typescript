#!/usr/bin/env node
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { invalid, millis, NeonError, positive } from './errors.js';
import { diffSchemas, Neon, type Point } from './index.js';

const commands: Record<string, string> = {
  init: '',
  branches: '',
  branch: 'NAME [--from BRANCH] [--at POINT] [--expires TIME] [--protected]',
  serve: 'BRANCH [--port PORT] [--read-only] [--at POINT]',
  sql: 'BRANCH SQL [--params JSON] [--at POINT]',
  history: 'BRANCH [--limit N] [--before VERSION]',
  snapshot: 'BRANCH NAME [--at POINT]',
  snapshots: 'BRANCH',
  'drop-snapshot': 'BRANCH NAME',
  restore: 'BRANCH --at POINT [--from BRANCH] [--if-head VERSION]',
  reset: 'BRANCH [--if-head VERSION]',
  diff: 'FROM TO',
  rename: 'BRANCH NAME',
  protect: 'BRANCH',
  unprotect: 'BRANCH',
  detach: 'BRANCH',
  expire: 'BRANCH TIME|never',
  sweep: '',
  delete: 'BRANCH',
  export: 'BRANCH FILE [--at POINT]',
  import: 'FILE',
  prune: '[--before TIME]',
  stats: '',
  verify: '',
};

function usage() {
  return [
    'Usage: neon-local [--dir DIRECTORY] COMMAND',
    '',
    ...Object.entries(commands).map(([cmd, options]) => '  ' + (cmd + ' ' + options).trim()),
    '',
    '  -h, --help  Show this help',
    '  --version   Print the installed version',
    '',
    'Example:',
    '  neon-local --dir ./orders init',
    '',
    'DIRECTORY defaults to .neon. Use init to create a project.',
    'POINT is a version number, an ISO timestamp with time zone, or @snapshot.',
    'Use - for SQL to read from standard input. Parameters form a JSON array.',
  ].join('\n');
}

function date(value: string): Date {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(Z|[+-]\d\d:\d\d)$/i.test(value)) {
    invalid('Use an ISO timestamp with a time zone');
  }
  // Date normalizes invalid calendar days. A cutoff must match the day typed.
  const day = value.slice(0, 10);
  const midnight = new Date(day + 'T00:00:00Z');
  if (
    !Number.isFinite(midnight.getTime()) ||
    midnight.toISOString().slice(0, 10) !== day ||
    Number(value.slice(11, 13)) > 23
  ) {
    invalid('Use a valid calendar date and time');
  }
  const result = new Date(value);
  millis(result);
  return result;
}

function point(value: string): Point {
  if (value.startsWith('@')) return { snapshot: value.slice(1) };
  if (/^\d+$/.test(value)) return positive(Number(value));
  return date(value);
}

async function input(text: string): Promise<string> {
  if (text !== '-') return text;
  let sql = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) sql += chunk;
  return sql;
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean' },
      dir: { type: 'string', short: 'd' },
      at: { type: 'string' },
      'read-only': { type: 'boolean' },
      port: { type: 'string' },
      from: { type: 'string' },
      params: { type: 'string' },
      expires: { type: 'string' },
      protected: { type: 'boolean' },
      'if-head': { type: 'string' },
      limit: { type: 'string' },
      before: { type: 'string' },
    },
  });
  if (values.version) return console.log(createRequire(import.meta.url)('../package.json').version);
  const [command, ...args] = positionals;
  if (!command || values.help || command === 'help') {
    console.log(usage());
    return;
  }
  if (!Object.hasOwn(commands, command)) invalid('Unknown command ' + command + '. See neon-local --help');
  const syntax = commands[command]!;
  const required = syntax.split(/[\[-]/, 1)[0]!.trim().split(' ').filter(Boolean);
  if (args.length !== required.length) invalid('Usage: neon-local ' + command + ' ' + syntax);
  for (const key of Object.keys(values)) {
    if (key !== 'dir' && key !== 'help' && !syntax.includes('--' + key))
      invalid('Unexpected --' + key + ' for ' + command);
  }
  const dir = values.dir ?? '.neon';
  if (!dir || dir === 'memory://') invalid('Use a local project directory');
  if (command !== 'init' && command !== 'import' && !existsSync(join(dir, 'neon.sqlite'))) {
    throw new NeonError('NOT_FOUND', 'Run neon-local --dir ' + dir + ' init first');
  }
  const a = args[0]!,
    b = args[1]!;
  const at = values.at === undefined ? undefined : point(values.at);
  const expected = values['if-head'] === undefined ? {} : { ifHead: positive(Number(values['if-head'])) };
  const from = values.from === undefined ? {} : { from: values.from };
  const db = await Neon.open(dir, command === 'import' ? { load: await readFile(a) } : {});
  try {
    switch (command) {
      case 'init':
      case 'import':
        return db.main.info;
      case 'branches':
        return db.listBranches();
      case 'branch':
        return (
          await db.createBranch(a, {
            ...from,
            ...(at !== undefined && { at }),
            ...(values.expires !== undefined && { expiresAt: date(values.expires) }),
            ...(values.protected && { protected: true }),
          })
        ).info;
      case 'serve': {
        const password = process.env.NEON_LOCAL_PASSWORD;
        const endpoint = await db.branch(a).listen({
          ...(password !== undefined && { password }),
          ...(at !== undefined && { at }),
          ...(values['read-only'] && { readOnly: true }),
          ...(values.port !== undefined && { port: Number(values.port) }),
        });
        const url = new URL(endpoint.url);
        if (password !== undefined) url.password = '';
        console.log(JSON.stringify({ branch: a, url: url.toString() }));
        await new Promise<void>((resolve) => {
          const stop = () => {
            process.off('SIGINT', stop);
            process.off('SIGTERM', stop);
            resolve();
          };
          process.on('SIGINT', stop);
          process.on('SIGTERM', stop);
        });
        return;
      }
      case 'sql': {
        const text = await input(b);
        const branch = db.branch(a);
        const params: unknown = values.params === undefined ? [] : JSON.parse(values.params);
        if (!Array.isArray(params)) invalid('Pass a JSON array to --params');
        if (at !== undefined) return [await branch.queryAt(at, text, params)];
        return values.params === undefined ? await branch.exec(text) : [await branch.query(text, params)];
      }
      case 'history':
        return db.branch(a).history({
          ...(values.limit !== undefined && { limit: positive(Number(values.limit)) }),
          ...(values.before !== undefined && { before: positive(Number(values.before)) }),
        });
      case 'snapshot':
        return await db.branch(a).snapshot(b, at);
      case 'snapshots':
        return db.branch(a).listSnapshots();
      case 'drop-snapshot':
        await db.branch(a).dropSnapshot(b);
        return { removed: b };
      case 'restore': {
        if (at === undefined) invalid('Supply --at POINT to restore');
        return await db.branch(a).restore(at, { ...from, ...expected });
      }
      case 'reset':
        return await db.branch(a).reset(expected);
      case 'diff':
        return await diffSchemas(db.branch(a), db.branch(b));
      case 'rename':
        await db.branch(a).rename(b);
        return db.branch(b).info;
      case 'protect':
      case 'unprotect':
        await db.branch(a).protect(command === 'protect');
        return db.branch(a).info;
      case 'detach':
        await db.branch(a).detach();
        return db.branch(a).info;
      case 'expire':
        await db.branch(a).setExpiration(b === 'never' ? null : date(b));
        return db.branch(a).info;
      case 'sweep':
        return await db.sweep();
      case 'delete':
        await db.deleteBranch(a);
        return { deleted: a };
      case 'export': {
        const data = await db.branch(a).export(at);
        await writeFile(b, data, { flag: 'wx', mode: 0o600 });
        return { file: b, bytes: data.byteLength };
      }
      case 'prune':
        return db.prune(values.before === undefined ? undefined : date(values.before));
      case 'stats':
        return db.stats();
      case 'verify':
        return db.verify();
    }
  } finally {
    await db.close();
  }
}

function json(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return '\\x' + Buffer.from(value).toString('hex');
  return value;
}

try {
  const result = await main();
  if (result !== undefined) console.log(JSON.stringify(result, json, 2));
} catch (error) {
  const code = error instanceof Error && 'code' in error ? String(error.code) : 'ERROR';
  if (error instanceof Error && 'code' in error && error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
    const message = error.message.split('. To specify a positional argument')[0];
    console.error(`neon-local: ${message}\nRun neon-local --help for usage.`);
  } else {
    console.error(code + ' ' + (error instanceof Error ? error.message : String(error)));
  }
  process.exitCode = 1;
}
