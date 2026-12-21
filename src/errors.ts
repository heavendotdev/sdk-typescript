// Heaven's refusals, as the /v1 API answers them (docs/API.md, "Answers";
// docs/COMMANDS.md, "JSON contract and durable requests"), and the client's
// own two for when no answer could be read.

/**
 * Error categories for program decisions. Branch on these, never on the
 * message, whose wording can change.
 *
 * `unknown` means the outcome is not established, never that it failed:
 * read the operation, or send the same change again with the same request
 * ID. `unavailable` means nothing changed and the same request can be sent
 * again later.
 */
export type ErrorKind =
  | "invalid"
  | "unauthenticated"
  | "denied"
  | "not_found"
  | "conflict"
  | "over_capacity"
  | "payment_required"
  | "rate_limited"
  | "busy"
  | "unknown"
  | "unauthorized"
  | "forbidden"
  | "insufficient_credit"
  | "method"
  | "too_large"
  | "snapshot_uploading"
  | "sandbox_busy"
  | "sandbox_not_running"
  | "file_refused"
  | "sandbox_failed"
  | "unavailable";

/** A command the message tells the reader to run, such as `sandbox start web`. */
export interface ErrorAction {
  /** The command's catalog name, such as `sandbox start`. */
  command: string;
  /** The command as the message quotes it, such as `sandbox start web`. */
  line: string;
}

/** The `error` object of a refused /v1 request, as Heaven sends it. */
export interface ServerError {
  kind: ErrorKind;
  message: string;
  request_id?: string;
  operation_id?: string;
  url?: string;
  action?: ErrorAction;
  retry_after?: number;
}

/** A refusal from Heaven, or a request whose answer could not be read. */
export class HeavenError extends Error {
  override name = "HeavenError";
  /** What went wrong; see {@link ErrorKind}. */
  readonly kind: ErrorKind;
  /** The HTTP status, when an answer arrived. */
  readonly status: number | undefined;
  /**
   * The request's ID: the error's `request_id`, else the `Idempotency-Key`
   * sent, else the `Heaven-Request-Id` header. Quote it to support. Send it
   * again as `requestId` only for a command that takes one (docs/API.md,
   * "Retries"); for those, a repeat answers the first request's answer and
   * never does the change twice.
   */
  readonly requestId: string | undefined;
  /** The operation a change with an unknown outcome may have started. */
  readonly operationId: string | undefined;
  /** The page that resolves it, such as Stripe's payment page for `payment_required`. */
  readonly url: string | undefined;
  /** The command the message suggests, for a program that offers its own control for it. */
  readonly action: ErrorAction | undefined;
  /** Seconds to wait before sending again, for `rate_limited`, `busy` and an `over_capacity` for a node with no room. */
  readonly retryAfter: number | undefined;
  /** The error object exactly as Heaven sent it, when it sent one. */
  readonly error: ServerError | undefined;

  constructor(
    kind: ErrorKind,
    message: string,
    details: {
      status?: number;
      requestId?: string;
      operationId?: string;
      url?: string;
      action?: ErrorAction;
      retryAfter?: number;
      error?: ServerError;
      cause?: unknown;
    } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.kind = kind;
    this.status = details.status;
    this.requestId = details.requestId;
    this.operationId = details.operationId;
    this.url = details.url;
    this.action = details.action;
    this.retryAfter = details.retryAfter;
    this.error = details.error;
  }
}

export function isHeavenError(value: unknown): value is HeavenError {
  return value instanceof HeavenError;
}
