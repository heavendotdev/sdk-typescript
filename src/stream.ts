import { HeavenError } from "./errors.ts";

// A command's output as it is written: /v1/computer/exec with
// `Accept: application/x-ndjson` (docs/API.md, "Running commands in a
// Computer") answers one JSON line per piece of output, `{"stdout":B64}` or
// `{"stderr":B64}`, then `{"exit_code":N}`, or `{"error":MESSAGE}` when no
// exit status arrived.

/**
 * How long a streamed command is waited for, from sending it to its exit
 * status, unless `timeoutMs` says otherwise: the lobby stops one after an
 * hour, and the minute more lets its last line arrive.
 */
export const STREAM_TIMEOUT_MS = 61 * 60_000;

// The longest line read; the lobby's are at most about 44 KiB.
const MAX_LINE = 16 << 20;

/** A piece of a command's output as it was written: not necessarily whole lines or characters. */
export interface OutputChunk {
  stream: "stdout" | "stderr";
  data: Uint8Array;
}

/** Where {@link ExecStream.copyTo} writes: a Node `Writable` such as `process.stdout`, or a `WritableStreamDefaultWriter`. */
export interface OutputSink {
  write(data: Uint8Array): unknown;
  once?(event: "drain", listener: () => void): unknown;
}

/**
 * A streamed command began but its exit status never arrived: whether it
 * finished is unknown, and it is never run again for you. Check the
 * Computer before running it again. {@link fromHeaven} is true when the
 * lobby ended the stream with its own error line (the message is its own),
 * false when the stream was cut, unreadable, past its timeout or cancelled
 * with {@link ExecStream.cancel}.
 */
export class ExecStreamError extends HeavenError {
  override name = "ExecStreamError";
  readonly fromHeaven: boolean;
  constructor(message: string, fromHeaven: boolean, requestId: string | undefined, cause?: unknown) {
    super("unknown", message, { status: 200, requestId, cause });
    this.fromHeaven = fromHeaven;
  }
}

/**
 * A command running in a Computer, from {@link Heaven.execStream}. Read it
 * once with `for await`, each {@link OutputChunk} as it arrives; once the
 * loop ends, {@link exitCode} is the command's exit status. Leaving the
 * loop early, {@link cancel} or the call's `signal` ends the request,
 * which stops the command.
 */
export class ExecStream implements AsyncIterable<OutputChunk> {
  /** `Heaven-Request-Id`, to quote to support. */
  readonly requestId: string | undefined;
  #body: ReadableStream<Uint8Array>;
  #stop: AbortController;
  #timeout: AbortSignal;
  #timeoutMs: number;
  #signal: AbortSignal | undefined;
  #exitCode: number | undefined;
  #read = false;

  /** @internal */
  constructor(response: Response, stop: AbortController, timeout: AbortSignal, timeoutMs: number, signal: AbortSignal | undefined) {
    this.requestId = response.headers.get("Heaven-Request-Id") ?? undefined;
    this.#body = response.body ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() });
    this.#stop = stop;
    this.#timeout = timeout;
    this.#timeoutMs = timeoutMs;
    this.#signal = signal;
  }

  /** The command's exit status, non-zero included, once the stream ended with it; until then `undefined`. */
  get exitCode(): number | undefined {
    return this.#exitCode;
  }

  /** Ends the request before the exit status arrives, which stops the command; reading then fails with an {@link ExecStreamError}. */
  cancel(): void {
    if (this.#exitCode === undefined) this.#stop.abort(new ExecStreamError(lostMessage("The stream was cancelled before the command's exit status arrived."), false, this.requestId));
  }

  /**
   * Writes the output to `stdout` and `stderr` as it arrives, waiting out
   * a Node stream's backpressure, and answers the exit status.
   */
  async copyTo(stdout: OutputSink, stderr: OutputSink): Promise<number> {
    for await (const chunk of this) {
      const sink = chunk.stream === "stderr" ? stderr : stdout;
      const wrote = sink.write(chunk.data);
      if (wrote instanceof Promise) await wrote;
      else if (wrote === false && sink.once) await new Promise<void>((resolve) => sink.once!("drain", resolve));
    }
    return this.#exitCode!;
  }

  [Symbol.asyncIterator](): AsyncIterator<OutputChunk> {
    if (this.#read) throw new TypeError("An ExecStream is read once.");
    this.#read = true;
    return this.#chunks();
  }

  async *#chunks(): AsyncGenerator<OutputChunk> {
    const reader = this.#body.getReader();
    let pending: Uint8Array = new Uint8Array(0);
    try {
      for (;;) {
        let next: ReadableStreamReadResult<Uint8Array>;
        try {
          next = await reader.read();
        } catch (cause) {
          throw this.#cut(cause);
        }
        if (next.done) {
          throw new ExecStreamError(lostMessage(pending.length ? "The stream ended in the middle of a line." : "The stream ended without the command's exit status."), false, this.requestId);
        }
        pending = pending.length ? concat(pending, next.value) : next.value;
        let start = 0;
        for (let end = pending.indexOf(10); end >= 0; end = pending.indexOf(10, start)) {
          const line = pending.subarray(start, end);
          start = end + 1;
          const parsed = this.#line(line);
          if (parsed === undefined) continue;
          if (typeof parsed === "number") {
            this.#exitCode = parsed;
            return;
          }
          yield parsed;
        }
        pending = pending.subarray(start);
        if (pending.length > MAX_LINE) throw new ExecStreamError(lostMessage("A line of the stream was too long to read."), false, this.requestId);
      }
    } finally {
      // Leaving before the exit status (a break, a failure) ends the
      // request, which stops the command.
      if (this.#exitCode === undefined) this.#stop.abort();
      reader.cancel().catch(() => {});
    }
  }

  // An output chunk, the exit status, or undefined for a line to skip; throws
  // for the lobby's error line or a line that cannot be read.
  #line(raw: Uint8Array): OutputChunk | number | undefined {
    const text = new TextDecoder().decode(raw).trim();
    if (!text) return undefined;
    let line: unknown;
    try {
      line = JSON.parse(text);
    } catch {
      line = undefined;
    }
    if (typeof line !== "object" || line === null || Array.isArray(line)) throw this.#unreadable();
    const fields = line as Record<string, unknown>;
    for (const stream of ["stdout", "stderr"] as const) {
      if (!(stream in fields)) continue;
      const data = decodeBase64(fields[stream]);
      if (!data) throw this.#unreadable();
      return { stream, data };
    }
    if (typeof fields.exit_code === "number" && Number.isInteger(fields.exit_code)) return fields.exit_code;
    if (typeof fields.error === "string") throw new ExecStreamError(fields.error, true, this.requestId);
    return undefined; // a line this SDK does not know yet
  }

  #unreadable(): ExecStreamError {
    return new ExecStreamError(lostMessage("A line of the stream could not be read."), false, this.requestId);
  }

  // Why a read of the body failed: the caller's signal, cancel(), the
  // stream's timeout or the connection.
  #cut(cause: unknown): unknown {
    if (this.#signal?.aborted) return this.#signal.reason;
    const reason = this.#stop.signal.reason;
    if (reason instanceof ExecStreamError) return reason;
    if (this.#timeout.aborted) {
      return new ExecStreamError(lostMessage(`No exit status within the stream's timeout (${this.#timeoutMs} ms).`), false, this.requestId, cause);
    }
    return new ExecStreamError(lostMessage("The stream was cut."), false, this.requestId, cause);
  }
}

export function lostMessage(reason: string): string {
  return `${reason} Whether the command finished is unknown: check the Computer before running it again.`;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

function decodeBase64(value: unknown): Uint8Array | undefined {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) return undefined;
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
