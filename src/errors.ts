export type NeonErrorCode =
  | 'INVALID_ARGUMENT'
  | 'CLOSED'
  | 'EXISTS'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'PROTECTED'
  | 'HAS_CHILDREN'
  | 'HAS_SNAPSHOTS'
  | 'HISTORY_UNAVAILABLE'
  | 'CORRUPT_STORAGE'
  | 'UNSUPPORTED_FORMAT'
  | 'TRANSACTION_OPEN'
  | 'READ_ONLY'
  | 'REENTRANT';

export class NeonError extends Error {
  override readonly name = 'NeonError';
  constructor(
    readonly code: NeonErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export function isNeonError<C extends NeonErrorCode = NeonErrorCode>(
  error: unknown,
  ...codes: C[]
): error is NeonError & { code: C } {
  return error instanceof NeonError && (!codes.length || codes.includes(error.code as C));
}

/** @internal */
export function invalid(message: string): never {
  throw new NeonError('INVALID_ARGUMENT', message);
}

/** @internal */
export function validName(name: string): string {
  if (
    typeof name !== 'string' ||
    !name.trim() ||
    name.trim() !== name ||
    /[\x00-\x1f\x7f]/.test(name) ||
    Buffer.byteLength(name) > 255 ||
    !name.isWellFormed()
  ) {
    invalid('Use a name of 1–255 UTF-8 bytes with printable characters and trimmed edges');
  }
  return name;
}

/** @internal */
export function millis(date: Date): number {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) invalid('Expected a valid Date');
  return date.getTime();
}

/** @internal */
export function positive(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) invalid('Expected a positive integer');
  return value;
}

export { DatabaseError } from 'postgres-database';
