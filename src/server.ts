import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import { Compute, type Runtime } from './compute.js';
import { invalid, isNeonError } from './errors.js';
import type { Point } from './types.js';

export interface ListenOptions {
  /** Bind 127.0.0.1 on this port. The default assigns a free port. */
  port?: number;
  /** Each connection starts from the latest published version and keeps its own read view. */
  readOnly?: boolean;
  /** Resolve once at startup. Historical endpoints always open read-only. */
  at?: Point;
  /** Defaults to a fresh random password for this endpoint. */
  password?: string;
  /** Maximum simultaneous sessions. Each authenticated session has a private compute. */
  maxConnections?: number;
}

export interface Endpoint extends AsyncDisposable {
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

class ProtocolError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function packet(type: string, data: Uint8Array) {
  const out = Buffer.allocUnsafe(data.length + 5);
  out[0] = type.charCodeAt(0);
  out.writeInt32BE(data.length + 4, 1);
  out.set(data, 5);
  return out;
}

function fatal(code: string, message: string) {
  return packet('E', Buffer.from('SFATAL\0VFATAL\0C' + code + '\0M' + message + '\0\0'));
}

const auth = (method: number) => packet('R', Uint8Array.of(0, 0, 0, method));
const ready = packet('Z', Buffer.from('I'));
const MAX_MESSAGE = 64 * 1024 * 1024;
const protocolError = () => new ProtocolError('08P01', 'Invalid PostgreSQL message');

function startup(socket: Socket, message: Buffer): boolean {
  if (message.length < 8) throw protocolError();
  const protocol = message.readInt32BE(4);
  if (protocol === 80877103 || protocol === 80877104) {
    socket.write('N');
    return false;
  }
  if (protocol >>> 16 !== 3) throw new ProtocolError('0A000', 'Use PostgreSQL protocol v3');
  if ((protocol & 0xffff) > 0) socket.write(packet('v', Buffer.alloc(8)));
  const fields = message.toString('utf8', 8).split('\0');
  const params = new Map<string, string>();
  for (let i = 0; i + 1 < fields.length && fields[i]; i += 2) params.set(fields[i]!, fields[i + 1]!);
  if (params.get('user') !== 'postgres' || (params.get('database') ?? 'postgres') !== 'postgres') {
    throw new ProtocolError('28000', 'Use the postgres user and database');
  }
  socket.write(auth(3));
  return true;
}

function authenticate(message: Buffer, password: Buffer) {
  const bytes = message.subarray(5, -1);
  if (
    message[0] !== 112 ||
    message.at(-1) !== 0 ||
    bytes.length !== password.length ||
    !timingSafeEqual(bytes, password)
  ) {
    throw new ProtocolError('28P01', 'Password authentication failed');
  }
}

function readyStatus(response: Uint8Array, intermediate = false): number | undefined {
  const data = Buffer.from(response.buffer, response.byteOffset, response.byteLength);
  let state;
  for (let offset = 0; offset < data.length;) {
    const size = data.readUInt32BE(offset + 1);
    if (size < 4 || offset + size + 1 > data.length) throw protocolError();
    // A prior COMMIT in this same exchange cannot be checkpointed until
    // COPY returns, so keep its acknowledgement private.
    if (
      intermediate &&
      data[offset] === 67 &&
      size === 11 &&
      data.toString('ascii', offset + 5, offset + 11) === 'COMMIT'
    ) {
      throw new ProtocolError('0A000', 'Send COMMIT in a separate request before COPY FROM STDIN');
    }
    if (data[offset] === 90) state = data[offset + 5];
    offset += size + 1;
  }
  return state;
}

// Read the four- or five-byte header first. A fragmented frame gets a
// single allocation, and coalesced frames share their original socket buffer.
function frameReader(socket: Socket) {
  const chunks = socket.iterator({ destroyOnReturn: false });
  let pending: Buffer = Buffer.alloc(0);
  async function fill(): Promise<boolean> {
    while (!pending.length) {
      const chunk = await chunks.next();
      if (chunk.done) return false;
      pending = chunk.value;
    }
    return true;
  }
  async function copy(to: Buffer, offset: number) {
    while (offset < to.length) {
      if (!(await fill())) throw protocolError();
      const count = pending.copy(to, offset);
      pending = pending.subarray(count);
      offset += count;
    }
  }
  return async (started: boolean, limit: number) => {
    if (!(await fill())) return null;
    const prefix = started ? 1 : 0;
    const headerSize = 4 + prefix;
    const split = pending.length < headerSize;
    const header = split ? Buffer.allocUnsafe(headerSize) : pending;
    if (split) await copy(header, 0);
    const length = header.readUInt32BE(prefix) + prefix;
    if (length < headerSize || length > limit) throw protocolError();
    if (!split && pending.length >= length) {
      const frame = pending.subarray(0, length);
      pending = pending.subarray(length);
      return frame;
    }
    const frame = Buffer.allocUnsafe(length);
    if (split) header.copy(frame);
    await copy(frame, split ? headerSize : 0);
    return frame;
  };
}

async function send(socket: Socket, response: Uint8Array) {
  if (response.length)
    await new Promise<void>((resolve, reject) => {
      socket.write(response, (error) => (error ? reject(error) : resolve()));
    });
}

interface InteractiveProtocol {
  protocolWithInput?(
    request: Uint8Array,
    more: (reply: Uint8Array) => Promise<Uint8Array | null>,
  ): Promise<Uint8Array>;
}

async function session(
  socket: Socket,
  runtime: Runtime,
  id: string,
  password: Buffer,
  readOnly: boolean,
  at: number | undefined,
) {
  let compute: Compute | undefined;
  let started = false;
  const read = frameReader(socket);
  let extended: Buffer[] = [];
  let queued = 0;
  let idle = true;
  socket.setNoDelay(true);
  socket.setTimeout(15000, () => socket.destroy());
  try {
    for (;;) {
      const message = await read(started, compute ? MAX_MESSAGE : 10000);
      if (!message) return;
      if (!started) {
        started = startup(socket, message);
        continue;
      }
      if (!compute) {
        authenticate(message, password);
        socket.setTimeout(0);
        compute = await Compute.open(runtime.store, id, runtime.worker, at, readOnly);
        const status = Array.from(compute.db.parameters, ([key, value]) =>
          packet('S', Buffer.from(key + '\0' + value + '\0')),
        );
        socket.write(Buffer.concat([auth(0), ...status, ready]));
        continue;
      }
      const type = String.fromCharCode(message[0]!);
      if (type === 'X') return;
      // PostgreSQL ignores data still in flight after an early COPY error.
      if (!extended.length && (type === 'd' || type === 'c' || type === 'f')) continue;
      extended.push(message);
      queued += message.length;
      if (queued > MAX_MESSAGE) throw protocolError();
      if (!['Q', 'F', 'S', 'H'].includes(type)) continue;
      // Preserve session settings and named plans. Silently swapping in a
      // newer database would lose them, so a stale session reconnects.
      if (idle && !readOnly && compute.version !== runtime.store.branch(id).head) {
        throw new ProtocolError('40001', 'This branch advanced. Reconnect to read its latest version');
      }
      const request = extended.length === 1 ? message : Buffer.concat(extended, queued);
      const db: typeof compute.db & InteractiveProtocol = compute.db;
      // A worker can pause inside PostgreSQL's COPY reader while this socket
      // delivers the server's response and waits for the next complete frame.
      const response =
        runtime.worker && db.protocolWithInput
          ? await db.protocolWithInput(request, async (partial) => {
              if (partial.length) readyStatus(partial, true);
              await send(socket, partial);
              return read(true, MAX_MESSAGE);
            })
          : await db.protocol(request);
      extended = [];
      queued = 0;
      idle = readyStatus(response) === 73;
      if (idle) await compute.publish(runtime.store, id, readOnly);
      // Acknowledge a transaction only once its checkpoint is durable.
      await send(socket, response);
      if (compute.db.closed) return;
    }
  } catch (error) {
    if (!socket.destroyed) {
      if (error instanceof ProtocolError) socket.write(fatal(error.code, error.message));
      else if (isNeonError(error, 'CONFLICT'))
        socket.write(fatal('40001', 'Concurrent write. Reconnect and retry the transaction'));
      else if (isNeonError(error, 'READ_ONLY')) socket.write(fatal('25006', error.message));
      else if (isNeonError(error, 'HISTORY_UNAVAILABLE')) socket.write(fatal('55000', error.message));
      else if (isNeonError(error, 'NOT_FOUND')) socket.write(fatal('3D000', 'Branch was deleted'));
      else socket.write(fatal('58000', 'Could not complete the branch operation'));
    }
  } finally {
    if (!socket.destroyed) socket.end(() => socket.destroy());
    await compute?.db.close();
  }
}

/** @internal */
export async function listen(runtime: Runtime, id: string, options: ListenOptions): Promise<Endpoint> {
  const password = options.password ?? randomBytes(24).toString('base64url');
  const port = options.port ?? 0;
  const limit = options.maxConnections ?? 4;
  if (
    !password ||
    password.includes('\0') ||
    Buffer.byteLength(password) > 1024 ||
    !password.isWellFormed()
  ) {
    invalid('Provide a password of 1–1024 UTF-8 bytes');
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) invalid('Use a port between 0 and 65535');
  if (!Number.isSafeInteger(limit) || limit < 1) invalid('Choose a positive connection limit');
  runtime.store.branch(id);
  const at = options.at === undefined ? undefined : runtime.store.point(id, options.at).id;
  const readOnly = at !== undefined || options.readOnly === true;
  const sessions = new Map<Socket, Promise<void>>();
  const host = '127.0.0.1';
  const server = createServer((socket) => {
    socket.on('error', () => socket.destroy());
    if (sessions.size >= limit) {
      socket.end(fatal('53300', 'Local connection limit reached'), () => socket.destroy());
      return;
    }
    const done = session(socket, runtime, id, Buffer.from(password), readOnly, at)
      .catch(() => socket.destroy())
      .then(() => {
        sessions.delete(socket);
      });
    sessions.set(socket, done);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing endpoint address');
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const socket of sessions.keys()) socket.destroy();
      await Promise.all([stopped, ...sessions.values()]);
      runtime.endpoints.delete(close);
    })());
  runtime.endpoints.add(close);
  return {
    host,
    port: address.port,
    url:
      'postgresql://postgres:' + encodeURIComponent(password) + '@' + host + ':' + address.port + '/postgres',
    close,
    [Symbol.asyncDispose]: close,
  };
}
