import type { ProblemCode } from "./contract.ts";

/**
 * Why a request failed. Branch on it. Never on the message, whose wording
 * can change. Heaven can add codes, so keep a default branch.
 *
 * Some codes come from the SDK itself. `no_answer` means that no usable
 * answer arrived. `sandbox_failed` and `job_failed` mean that a wait ended
 * without the result it was for. `cleanup_failed` means that a sandbox which
 * the SDK was to delete could not be deleted. `aborted` is a
 * {@link SandboxAborted}.
 *
 * Three are about a command's input. `stdin_offset` means that a write or a
 * close has to say where in the input it is, or that it is not where the
 * command's input goes on. `stdin_conflict` means that an earlier write may
 * have arrived in part, or that something else writes to the command too.
 * `stdin_closed` means that the command took no more before all of the input
 * was known to have arrived.
 */
export type ErrorCode =
  | ProblemCode
  // The SDK's own.
  | "no_answer"
  | "sandbox_failed"
  | "job_failed"
  | "cleanup_failed"
  | "stdin_offset"
  | "stdin_conflict"
  | "stdin_closed"
  | "aborted"
  | (string & {});

/** What a {@link HeavenError} knows besides its code and message. */
export interface ErrorDetails {
  /** The HTTP status, when an answer arrived. */
  status?: number;
  /** The option or field that is wrong. */
  field?: string;
  /** The permission that the key lacks. */
  permission?: string;
  /** The state that ruled the request out. */
  state?: string;
  /** The sandbox to look at, by its ID. */
  sandbox?: string;
  /** The run to look at. */
  run?: string;
  /** The command to look at. After an `exec` with `outcomeUnknown`, the ID that it has if it was started. */
  job?: string;
  /** The limit that was hit. */
  limit?: number;
  /** The offset to write a command's input from. The message says what to write there. */
  offset?: number;
  /** How much credit is missing, in millionths of a US dollar. */
  missingMicros?: number;
  /** Nothing is wrong with the request. The SDK sent it again after this wait, and it was still refused. */
  retryAfterSeconds?: number;
  /** How many times the SDK sent the request, when it sent it at all. */
  attempts?: number;
  /** What else Heaven said, under the API's own names. A newer Heaven can say more than this version of the SDK knows. */
  details?: Readonly<Record<string, unknown>>;
  /**
   * True when a change may have been made although the call failed. An answer
   * was lost or unusable, or it was a 503, which Heaven can send after it
   * accepted a change, or Heaven said that an earlier request with this key
   * was sent on. It stays true if a later try was refused with another
   * code. Never true for a read, or when Heaven only refused.
   *
   * Send the same change again with `idempotencyKey` to get what the first
   * one made, or to make it now. Never send it with a new key, which can make
   * it twice. A job's `cancel` takes no key and can be made again as it is,
   * and `writeStdin` with `offset`.
   *
   * Two are different, so look at the path, and then decide. With the code
   * `outcome_unknown` the sandbox did not confirm that it changed the file,
   * and the same key only gets that answer again. A copy into the sandbox has
   * no key, and by the next one another program can have changed the files.
   */
  outcomeUnknown?: boolean;
  /** The key that the change was sent with. Send the same change with it again and it is never done twice. */
  idempotencyKey?: string;
  /** With `cleanup_failed`, what had failed before, such as what your callback threw. `cause` is why the delete failed. */
  suppressed?: unknown;
  cause?: unknown;
}

/** A request that Heaven refused, or one that got no usable answer. */
export class HeavenError extends Error {
  override name = "HeavenError";
  readonly code: ErrorCode;
  readonly status?: number;
  readonly field?: string;
  readonly permission?: string;
  readonly state?: string;
  readonly sandbox?: string;
  readonly run?: string;
  readonly job?: string;
  readonly limit?: number;
  readonly offset?: number;
  readonly missingMicros?: number;
  readonly retryAfterSeconds?: number;
  readonly attempts?: number;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly outcomeUnknown?: boolean;
  readonly idempotencyKey?: string;
  readonly suppressed?: unknown;

  constructor(code: ErrorCode, message: string, details: ErrorDetails = {}) {
    const { cause, ...rest } = details;
    super(message, cause === undefined ? undefined : { cause });
    this.code = code;
    Object.assign(this, rest);
  }
}

export function isHeavenError(value: unknown): value is HeavenError {
  return value instanceof HeavenError;
}
