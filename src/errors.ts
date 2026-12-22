/**
 * Why a request failed. Branch on it. Never on the message, whose wording
 * can change. Heaven can add codes, so keep a default branch.
 *
 * Four codes come from the SDK itself. `no_answer` means that no usable
 * answer arrived. `sandbox_failed` and `job_failed` mean that a wait ended
 * without the result it was for. `cleanup_failed` means that a new sandbox
 * did not start and could not be deleted.
 */
export type ErrorCode =
  | "invalid_request"
  | "unauthenticated"
  | "insufficient_credit"
  | "spending_cap_reached"
  | "budget_reached"
  | "permission_missing"
  | "forbidden"
  | "not_found"
  | "name_taken"
  | "idempotency_key_reused"
  | "wrong_state"
  | "sandbox_busy"
  | "snapshot_uploading"
  | "snapshot_unavailable"
  | "size_unavailable"
  | "cannot_be_placed"
  | "domain_filter_unavailable"
  | "memory_saved"
  | "memory_unusable"
  | "save_failed"
  | "disk_lost"
  | "changed"
  | "sandbox_outdated"
  | "file_refused"
  | "too_large"
  | "too_many_requests"
  | "too_many_starts"
  | "too_many_sandboxes"
  | "unavailable"
  | "no_answer"
  | "sandbox_failed"
  | "job_failed"
  | "cleanup_failed"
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
  /** The run to look at. */
  run?: string;
  /** The command to look at. */
  job?: string;
  /** The limit that was hit. */
  limit?: number;
  /** How much credit is missing, in millionths of a US dollar. */
  missingMicros?: number;
  /** Nothing is wrong with the request. The SDK sent it again after this wait, and it was still refused. */
  retryAfterSeconds?: number;
  /** The key that the change was sent with. Send the same change with it again and it is never done twice. */
  idempotencyKey?: string;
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
  readonly run?: string;
  readonly job?: string;
  readonly limit?: number;
  readonly missingMicros?: number;
  readonly retryAfterSeconds?: number;
  readonly idempotencyKey?: string;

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
