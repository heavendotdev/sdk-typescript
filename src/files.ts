import { HeavenError } from "./errors.ts";
import type { CallOptions, Heaven } from "./client.ts";

// Files in a Computer, moved through /v1/computer/exec as `scp` moves them
// (docs/API.md, "Running commands in a Computer"): an upload is the
// request body, a download the answer's, each streamed so a file of any
// size takes the same memory.

/** An upload's answer: the file's path in the Computer and the bytes it now holds. */
export interface UploadResult {
  path: string;
  bytes: number;
}

/** What an upload sends: bytes, text (as UTF-8), a Blob (such as `fs.openAsBlob`), or a stream of bytes read to its end. */
export type UploadSource = Uint8Array | ArrayBuffer | string | Blob | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;

/** Options of an upload. */
export interface UploadOptions extends CallOptions {
  /** The file's permissions, such as `0o644` or `"0644"`. Left out, a file already there keeps its own. */
  mode?: number | string;
}

/**
 * A download cut short after {@link bytes} arrived. Reading changes
 * nothing in the Computer, so it can be sent again. The stream that
 * {@link Files.download} answered gave those bytes and then this error,
 * never an end, and {@link Files.downloadFile} left the local file as it was.
 */
export class DownloadCutError extends HeavenError {
  override name = "DownloadCutError";
  /** How many bytes arrived before the download was cut short. */
  readonly bytes: number;
  constructor(message: string, bytes: number, cause?: unknown) {
    super("unavailable", message, { cause });
    this.bytes = bytes;
  }
}

const RESEND_AFTER_MS = 1000;

/** Files in a Computer: `heaven.files`. They need the `exec` command and a running Computer. */
export class Files {
  readonly #heaven: Heaven;
  readonly #retries: number;
  readonly #stallMs: number;

  /** @internal */
  constructor(heaven: Heaven, retries: number, stallMs: number) {
    this.#heaven = heaven;
    this.#retries = retries;
    this.#stallMs = stallMs;
  }

  /**
   * Replaces the file at `path` in `computer` with `source`. Heaven writes
   * beside the old file and renames over it once the bytes are whole, so
   * a refused or broken upload leaves the old file as it was.
   *
   * Repeating an upload is harmless, so one whose connection failed is
   * sent again, a second apart, when its source can be read again (bytes,
   * text or a Blob). A stream is read once: if it was sent whole and the
   * answer was lost the error is `unknown` (read the file to see whether it
   * changed); if it broke before then, `unavailable`, and the file is
   * unchanged.
   */
  async upload(computer: string, path: string, source: UploadSource, options: UploadOptions = {}): Promise<UploadResult> {
    const query = { computer, upload: remotePath(path), mode: fileMode(options.mode) };
    const open = sourceOf(source);
    for (let attempt = 0; ; attempt++) {
      const call = new Stall(this.#stallMs, options.signal);
      const body = counted(open(), call);
      try {
        const response = await this.#heaven.transfer({ method: "POST", path: "/v1/computer/exec", query, body: body.stream, signal: call.signal });
        call.arm();
        const answer = (await response.json().catch(() => undefined)) as { version?: number; data?: UploadResult } | undefined;
        if (answer?.version !== 1 || !answer.data) throw new TypeError("not Heaven's answer");
        return { path: answer.data.path, bytes: answer.data.bytes };
      } catch (cause) {
        if (options.signal?.aborted) throw options.signal.reason;
        if (body.failed !== undefined) throw body.failed;
        if (cause instanceof HeavenError && cause.error) throw cause; // Heaven's own refusal
        // A stream is sent again only if fetch never asked it for a byte.
        const resend = !call.timedOut && attempt < this.#retries && (open.again || !body.started);
        if (resend) {
          await sleep(RESEND_AFTER_MS, options.signal);
          continue;
        }
        const why = failure(call, cause);
        if (body.whole) {
          throw new HeavenError("unknown", `${why}. The upload to ${path} on ${computer} was sent whole, so whether the file was replaced is unknown: read it to see, or send it again.`, { cause });
        }
        throw new HeavenError("unavailable", `${why}. The upload to ${path} on ${computer} was cut short after ${body.sent} bytes, so the file is unchanged.`, { cause });
      } finally {
        call.done();
      }
    }
  }

  /**
   * Replaces the file at `path` in `computer` with the local file at
   * `localPath` (Node), read as it is sent and again if it must be resent.
   */
  async uploadFile(computer: string, localPath: string, path: string, options: UploadOptions = {}): Promise<UploadResult> {
    const fs = (await import("node:fs" as string)) as { openAsBlob(path: string): Promise<Blob> };
    return this.upload(computer, path, await fs.openAsBlob(localPath), options);
  }

  /**
   * The file at `path` in `computer`, as a stream of its bytes as they
   * arrive. A missing or unreadable file is refused here, before any
   * byte. A download cut short makes the stream fail with a
   * {@link DownloadCutError} after the bytes that arrived, never end as
   * if whole: a reader that keeps what it read must discard it then, or
   * use {@link downloadFile}. Sent again, a second apart, only while no
   * byte has arrived.
   */
  async download(computer: string, path: string, options: CallOptions = {}): Promise<ReadableStream<Uint8Array>> {
    const query = { computer, download: remotePath(path) };
    for (let attempt = 0; ; attempt++) {
      const call = new Stall(this.#stallMs, options.signal);
      let response: Response;
      try {
        response = await this.#heaven.transfer({ method: "GET", path: "/v1/computer/exec", query, signal: call.signal });
      } catch (cause) {
        call.done();
        if (options.signal?.aborted) throw options.signal.reason;
        if (cause instanceof HeavenError && cause.error) throw cause;
        if (!call.timedOut && attempt < this.#retries) {
          await sleep(RESEND_AFTER_MS, options.signal);
          continue;
        }
        throw new HeavenError("unavailable", `${failure(call, cause)}. A download changes nothing; send it again.`, { cause });
      }
      call.pause(); // until the reader asks for bytes
      const reader = response.body!.getReader();
      let bytes = 0;
      return new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            call.arm();
            let chunk: ReadableStreamReadResult<Uint8Array>;
            try {
              chunk = await reader.read();
            } catch (cause) {
              call.done();
              if (options.signal?.aborted) return controller.error(options.signal.reason);
              const why = call.timedOut ? "Heaven stopped sending" : "The connection failed";
              return controller.error(new DownloadCutError(`${why}. The download of ${path} from ${computer} was cut short after ${bytes} bytes.`, bytes, cause));
            }
            call.pause();
            if (chunk.done) {
              call.done();
              return controller.close();
            }
            bytes += chunk.value.byteLength;
            controller.enqueue(chunk.value);
          },
          cancel(reason) {
            call.done();
            return reader.cancel(reason);
          },
        },
        { highWaterMark: 0 },
      );
    }
  }

  /**
   * Writes the file at `path` in `computer` to `localPath` (Node) and
   * answers how many bytes it wrote. It writes beside `localPath` and
   * renames over it only once the file is whole, so a refusal or a
   * download cut short leaves a file already there as it was; one cut
   * short starts over, up to the client's `retries`. A replaced file keeps
   * its permissions; a new one gets the umask's.
   */
  async downloadFile(computer: string, path: string, localPath: string, options: CallOptions = {}): Promise<number> {
    const fs = (await import("node:fs/promises" as string)) as NodeFs;
    const nodePath = (await import("node:path" as string)) as { dirname(p: string): string; basename(p: string): string; join(...p: string[]): string };
    const part = nodePath.join(nodePath.dirname(localPath), `.${nodePath.basename(localPath)}.${globalThis.crypto.randomUUID().slice(0, 12)}.part`);
    const file = await fs.open(part, "wx", 0o666); // a new file's mode, less the umask
    let placed = false;
    try {
      for (let attempt = 0; ; attempt++) {
        await file.truncate(0);
        let written = 0;
        try {
          const reader = (await this.download(computer, path, options)).getReader();
          for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
            await file.write(chunk.value, 0, chunk.value.byteLength, written);
            written += chunk.value.byteLength;
          }
        } catch (err) {
          if (err instanceof DownloadCutError && attempt < this.#retries && !options.signal?.aborted) {
            await sleep(RESEND_AFTER_MS, options.signal);
            continue;
          }
          throw err;
        }
        await file.sync();
        const kept = await fs.stat(localPath).then((s) => s.mode & 0o7777, () => undefined);
        if (kept !== undefined) await file.chmod(kept);
        await file.close();
        await fs.rename(part, localPath);
        placed = true;
        return written;
      }
    } finally {
      if (!placed) {
        await file.close().catch(() => {});
        await fs.rm(part, { force: true });
      }
    }
  }
}

// The parts of node:fs/promises downloadFile uses; the library is built
// without Node's types so that it loads in any runtime with fetch.
interface NodeFs {
  open(path: string, flags: string, mode: number): Promise<{
    truncate(len: number): Promise<void>;
    write(buffer: Uint8Array, offset: number, length: number, position: number): Promise<unknown>;
    sync(): Promise<void>;
    chmod(mode: number): Promise<void>;
    close(): Promise<void>;
  }>;
  stat(path: string): Promise<{ mode: number }>;
  rename(from: string, to: string): Promise<void>;
  rm(path: string, options: { force: boolean }): Promise<void>;
}

// A source opened for one attempt; `again` says it can be opened again
// from its start, so an upload that broke may be resent.
type Opener = (() => ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>) & { again: boolean };

function sourceOf(source: UploadSource): Opener {
  const replay = (open: () => ReadableStream<Uint8Array>): Opener => Object.assign(open, { again: true });
  if (typeof source === "string") source = new TextEncoder().encode(source);
  if (source instanceof ArrayBuffer) source = new Uint8Array(source);
  if (source instanceof Uint8Array) {
    const bytes = source;
    return replay(() => new Blob([bytes as Uint8Array<ArrayBuffer>]).stream());
  }
  if (typeof Blob !== "undefined" && source instanceof Blob) {
    const blob = source;
    return replay(() => blob.stream());
  }
  if (typeof source === "object" && source !== null && (typeof (source as ReadableStream).getReader === "function" || Symbol.asyncIterator in source)) {
    const once = source as ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;
    return Object.assign(() => once, { again: false });
  }
  throw new HeavenError("invalid", "An upload's source is bytes, text, a Blob or a stream of bytes; nothing was sent.");
}

// The request body: the source's bytes as fetch pulls them, counting what
// was handed on and whether the source ended, and keeping a failure of
// the source's own apart from the connection's. The source is opened only
// when fetch first asks for bytes, so one never asked is untouched.
function counted(source: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>, call: Stall) {
  const state = { started: false, sent: 0, whole: false, failed: undefined as unknown, stream: undefined as unknown as ReadableStream<Uint8Array> };
  let it: AsyncIterator<Uint8Array> | undefined;
  state.stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        state.started = true;
        it ??= iterate(source);
        call.pause(); // the source's own pace is not Heaven's
        let next: IteratorResult<Uint8Array>;
        try {
          next = await it.next();
        } catch (err) {
          state.failed = err;
          throw err;
        }
        call.arm();
        if (next.done) {
          state.whole = true;
          return controller.close();
        }
        if (!(next.value instanceof Uint8Array)) {
          state.failed = new HeavenError("invalid", "An upload's stream gives bytes (Uint8Array); nothing more was sent.");
          throw state.failed;
        }
        state.sent += next.value.byteLength;
        controller.enqueue(next.value);
      },
      async cancel() {
        await it?.return?.();
      },
    },
    { highWaterMark: 0 },
  );
  return state;
}

// A stream's or an iterable's chunks, read one at a time.
function iterate(source: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>): AsyncIterator<Uint8Array> {
  if (typeof (source as ReadableStream).getReader !== "function") return (source as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
  const reader = (source as ReadableStream<Uint8Array>).getReader();
  return {
    next: async () => {
      const r = await reader.read();
      return r.done ? { done: true, value: undefined } : { done: false, value: r.value };
    },
    return: async () => {
      await reader.cancel();
      return { done: true, value: undefined };
    },
  };
}

// One attempt's signal: the caller's, or Heaven making no progress for
// stallMs while it is armed. Unlike the client's timeout for a whole
// answer, a transfer may take as long as it keeps moving.
class Stall {
  readonly signal: AbortSignal;
  timedOut = false;
  readonly #controller = new AbortController();
  readonly #ms: number;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #ended = false;
  #unlisten: () => void = () => {};

  constructor(ms: number, caller: AbortSignal | undefined) {
    this.#ms = ms;
    this.signal = this.#controller.signal;
    if (caller) {
      const abort = () => this.#controller.abort(caller.reason);
      if (caller.aborted) abort();
      caller.addEventListener("abort", abort, { once: true });
      this.#unlisten = () => caller.removeEventListener("abort", abort);
    }
    this.arm();
  }

  arm(): void {
    this.pause();
    if (this.#ended) return; // fetch may still pull a body after the answer
    this.#timer = setTimeout(() => {
      this.timedOut = true;
      this.#controller.abort(new HeavenError("unavailable", "Heaven made no progress in time."));
    }, this.#ms);
  }

  pause(): void {
    clearTimeout(this.#timer);
  }

  done(): void {
    this.#ended = true;
    this.pause();
    this.#unlisten();
  }
}

// Why an attempt failed, for its message.
function failure(call: Stall, cause: unknown): string {
  if (call.timedOut) return "Heaven made no progress in time";
  if (cause instanceof HeavenError && cause.status !== undefined) return `Heaven's answer couldn't be read (HTTP ${cause.status})`;
  return "The connection failed";
}

function remotePath(path: string): string {
  if (!path) throw new HeavenError("invalid", "A file's path in the Computer is needed, such as /srv/app.tar; nothing was sent.");
  return path;
}

function fileMode(mode: number | string | undefined): string | undefined {
  if (mode === undefined) return undefined;
  const text = typeof mode === "number" ? mode.toString(8).padStart(4, "0") : mode;
  if (!/^[0-7]{1,4}$/.test(text)) throw new HeavenError("invalid", `mode is the file's permissions in octal, such as 0o644 or "0644", not ${JSON.stringify(mode)}; nothing was sent.`);
  return text;
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason)), { once: true });
  });
}
