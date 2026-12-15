import { type Heaven, type ChangeOptions, type CallOptions, type Fields, newRequestId, toBase64, fromBase64 } from "./client.ts";
import { HeavenError } from "./errors.ts";

/** Options shared by lifecycle changes and commands. */
export interface SandboxOptions extends ChangeOptions {
  /** Set false to detach immediately after acceptance. */
  wait?: boolean;
  /** Local wait limit in milliseconds, independent of the sandbox lifetime. Default 60 seconds. */
  timeoutMs?: number;
}

export interface SandboxCreateOptions extends SandboxOptions {
  /** Set "off" to disable outbound access or "integrations" to allow only the managed gateway. */
  outbound?: "off" | "integrations";
  idleSeconds?: number;
  onIdle?: "memory" | "files";
  /** Boot from this named disk. Omit size, nested, outbound and template. */
  snapshot?: string;
  /** Total compute budget in US microdollars across all runs of this sandbox. */
  budgetMicros?: number;
  name?: string;
  nested?: boolean;
  template?: string;
  templateDigest?: string;
  size?: string;
  seconds?: number;
}

/** Options of `start` and `resume`: an optional original size and new lifetime. */
export type SandboxStartOptions = Omit<SandboxCreateOptions, "idleSeconds" | "onIdle" | "snapshot" | "outbound" | "name" | "budgetMicros" | "nested" | "template" | "templateDigest">;

/** A named disk save. Times are Unix nanoseconds. */
export interface SandboxSnapshot {
  snapshot: string;
  sandbox: string;
  source_ticket: string;
  size: string;
  nested: boolean;
  bytes: number;
  phase: "ready" | "deleted" | "expired";
  created_at: number;
  expires_at: number;
}

type SnapshotResponse = { snapshots: SandboxSnapshot[] };

function snapshotReceipt(data: SnapshotResponse): SandboxSnapshot {
  const item = data.snapshots?.[0];
  if (!item || data.snapshots.length !== 1) throw new Error("Missing snapshot receipt");
  return item;
}

/** A snapshot of a project's sandbox. Numeric timestamps are Unix nanoseconds. */
export interface SandboxStatus {
  idle?: { on_idle: "files" | "memory"; seconds: number; check_after: number };
  sandbox: string;
  /** RFC 3339 creation time provided by list responses. */
  created_at?: string;
  name?: string;
  ticket: string;
  phase: string;
  pending: boolean;
  reason?: string;
  outcome?: string;
  /** What a stopped or suspended sandbox kept. `files` after `stop`, `memory` after `suspend`. */
  persistence?: "files" | "memory";
  checkpoint?: string;
  enqueued?: number;
  expires?: number;
  deadline?: number;
  usage?: { rate: number; held: number; charged: number; elapsed: number };
}

/** What a lifecycle change must finish as for its wait to succeed. */
export type SandboxGoal = "running" | "stopped" | "suspended" | "destroyed";

export interface SandboxProject {
  selected: string;
  project: { id: string; name: string; role: string; cap: number };
  actions: string[];
}

export interface SandboxStorage {
  sandbox: string;
  name: string;
  pending: boolean;
  phase: string;
  storage: {
    save: string;
    revision: string;
    quote?: string;
    bytes: number;
    saved_at: number;
    free_until: number;
    expires_at: number;
    deleted_at?: number;
    micros_per_gib_second: number;
    micros_per_gib_30_days?: number;
    quoted_until?: number;
    maximum: number;
    held: number;
    estimated: number;
    charged: number;
    due_for_deletion: boolean;
    settled: boolean;
  };
}

export interface SandboxWallet {
  cap: number;
  funded: number;
  held: number;
  spent: number;
  available: number;
}

export interface SandboxPreview {
  name: string;
  url?: string;
  expires_at?: number;
  pending?: boolean;
  active?: boolean;
  port: number;
  visibility: "private" | "link" | "public";
  revision: number;
}

export interface PreviewOptions extends ChangeOptions {
  visibility?: SandboxPreview["visibility"];
  /** Lifetime in seconds for link previews. */
  expiresIn?: number;
}

export interface SandboxLogs {
  output: Uint8Array;
  next: number;
  pending: boolean;
  exit_code?: number;
}

interface JobData {
  job: string;
  pending: boolean;
  output?: string;
  exit_code?: number;
}

const SANDBOXES = "/v1/sandboxes";
const TICKETS = "/v1/sandbox-tickets";
const SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;

// One dynamic path segment. Sandbox IDs, names, tickets and jobs are 1 to
// 64 ASCII letters, digits, dashes or underscores, so a value that could
// add a path, a query or another host is refused before anything is sent.
function segment(value: unknown, what: string): string {
  if (typeof value !== "string" || !SEGMENT.test(value)) {
    throw new HeavenError("invalid", `The ${what} ${JSON.stringify(value)} is not 1 to 64 ASCII letters, digits, dashes or underscores. Nothing was sent.`);
  }
  return encodeURIComponent(value);
}

function sandboxPath(sandbox: string, ...rest: string[]): string {
  return [SANDBOXES, segment(sandbox, "sandbox"), ...rest].join("/");
}

function ticketPath(ticket: string, ...rest: string[]): string {
  return [TICKETS, segment(ticket, "ticket"), ...rest].join("/");
}

async function get<T>(client: Heaven, path: string, query: Fields, signal?: AbortSignal, operationId?: string): Promise<T> {
  try {
    return (await client.request<T>({ method: "GET", path, query, signal })).data;
  } catch (err) {
    if (err instanceof HeavenError && !err.operationId && operationId) {
      throw new HeavenError(err.kind, err.message, { ...err, operationId, cause: err });
    }
    throw err;
  }
}

async function send<T>(
  client: Heaven,
  method: "POST" | "DELETE",
  path: string,
  body: Fields | Uint8Array | undefined,
  options: ChangeOptions,
  query?: Fields,
): Promise<T> {
  const { signal, requestId = newRequestId() } = options;
  return (await client.request<T>({ method, path, body, query, signal, requestId })).data;
}

/** A local timeout. Keep the handle to wait again or reconnect by ticket or job. */
export class SandboxTimeout extends Error {
  override name = "SandboxTimeout";
  readonly handle: Sandbox | SandboxJob;

  constructor(handle: Sandbox | SandboxJob) {
    super("The wait expired. The server operation was left alone.");
    this.handle = handle;
  }
}

/**
 * A lifecycle change that finished without the result it asked for, such as
 * a suspend that kept no memory. `operationId` is the ticket and `handle` the
 * final snapshot. Nothing else is sent.
 */
export class SandboxFailed extends HeavenError {
  override name = "SandboxFailed";
  readonly handle: Sandbox;

  constructor(message: string, handle: Sandbox, ticket: string) {
    super("sandbox_failed", message, { operationId: ticket });
    this.handle = handle;
  }
}

// Why a finished status is not what the change asked for, or undefined.
function shortfall(goal: SandboxGoal, status: SandboxStatus): string | undefined {
  const { phase, outcome, reason, persistence } = status;
  if (goal === "running") return phase === "running" ? undefined : reason || outcome || phase;
  const wanted = goal === "destroyed" ? "destroyed" : "suspended";
  if (phase !== "closed" || outcome !== wanted) return reason || outcome || phase;
  if (goal === "destroyed") return undefined;
  const kept = goal === "stopped" ? "files" : "memory";
  if (persistence === kept) return undefined;
  const got = persistence ? `"${persistence}"` : "no persistence";
  return `The ${goal === "stopped" ? "stop" : "suspend"} finished with ${got}, not "${kept}".`;
}

async function pause(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, 250);
    function stop() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", stop, { once: true });
  });
}

async function poll<T extends Sandbox | SandboxJob>(
  current: T,
  options: SandboxOptions,
  read: (signal: AbortSignal) => Promise<T>,
  waiting: (item: T) => boolean = item => item.pending,
): Promise<T> {
  if (!waiting(current)) return current;
  const { timeoutMs = 60_000, signal: caller } = options;
  if (timeoutMs <= 0) throw new SandboxTimeout(current);
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
  try {
    while (waiting(current)) {
      await pause(signal);
      current = await read(signal);
    }
    return current;
  } catch (err) {
    if (timeout.aborted && !caller?.aborted) throw new SandboxTimeout(current);
    throw err;
  }
}

/** The sandboxes in the project selected by the API key. */
export class Sandboxes {
  readonly #client: Heaven;

  constructor(client: Heaven) {
    this.#client = client;
  }

  /** List this project's available disk snapshots. */
  async snapshots(options: CallOptions = {}): Promise<SandboxSnapshot[]> {
    return (await get<SnapshotResponse>(this.#client, "/v1/snapshots", {}, options.signal)).snapshots;
  }

  /** Delete a snapshot. Its name stays reserved. */
  async deleteSnapshot(name: string, options: ChangeOptions = {}): Promise<SandboxSnapshot> {
    const path = "/v1/snapshots/" + segment(name, "snapshot");
    return snapshotReceipt(await send<SnapshotResponse>(this.#client, "DELETE", path, undefined, options));
  }

  /** Create and wait for running. Set `wait: false` to return after acceptance. */
  async create(options: SandboxCreateOptions = {}): Promise<Sandbox> {
    const { name, size, seconds, outbound, snapshot, nested, template, templateDigest } = options;
    if (options.budgetMicros !== undefined && (!Number.isSafeInteger(options.budgetMicros) || options.budgetMicros < 1)) {
      throw new RangeError("budgetMicros must be a positive safe integer.");
    }
    const data = await send<SandboxStatus>(this.#client, "POST", SANDBOXES, {
      budget_micros: options.budgetMicros,
      name, size, seconds, outbound, snapshot, nested, idle_seconds: options.idleSeconds, on_idle: options.onIdle, template, template_digest: templateDigest,
    }, options);
    const box = new Sandbox(this.#client, data, "running");
    return options.wait === false ? box : box.wait(options);
  }

  /**
   * Run one command per temporary sandbox. Jobs retain input order and nonzero exits.
   * Each worker finishes cleanup before taking another command. An API error stops
   * submissions and waits for active workers to clean up. timeoutMs applies per wait.
   */
  async runBatch(commands: readonly string[], options: Pick<SandboxCreateOptions,
    "snapshot" | "size" | "template" | "templateDigest" | "outbound" | "timeoutMs" | "signal">
    & { maxConcurrency: number; seconds: number }): Promise<SandboxJob[]> {
    const { maxConcurrency, seconds, signal, timeoutMs, snapshot, size, template, templateDigest, outbound } = options;
    if (![maxConcurrency, seconds].every(n => Number.isSafeInteger(n) && n > 0)) {
      throw new RangeError("maxConcurrency and seconds must be positive integers");
    }
    if (timeoutMs !== undefined && !(Number.isFinite(timeoutMs) && timeoutMs > 0)) {
      throw new RangeError("timeoutMs must be positive and finite");
    }
    const items = Array.from(commands);
    if (!Array.isArray(commands) || items.some(c => typeof c !== "string" || !c.trim())) {
      throw new TypeError("pass an array of non-empty commands");
    }
    const results: SandboxJob[] = [];
    let next = 0;
    let stopped = false;
    const worker = async () => {
      try {
        while (!stopped && next < items.length) {
          signal?.throwIfAborted();
          const index = next++;
          // Take the receipt even if the caller aborts during creation.
          let box = await this.create({ snapshot, size, seconds, template, templateDigest, outbound, wait: false });
          try {
            box = await box.wait({ timeoutMs, signal });
            signal?.throwIfAborted();
            results[index] = await box.exec(items[index]!, { timeoutMs, signal });
          } catch (error) {
            stopped = true;
            throw error;
          } finally {
            await this.#cleanupBatch(box);
          }
        }
      } catch (error) {
        stopped = true;
        throw error;
      }
    };
    const workers = Array.from({ length: Math.min(maxConcurrency, items.length) }, worker);
    const settled = await Promise.allSettled(workers);
    for (const result of settled) if (result.status === "rejected") throw result.reason;
    return results;
  }

  async #cleanupBatch(box: Sandbox): Promise<void> {
    if (box.status.phase === "queued") {
      try {
        await box.cancel();
        return;
      } catch (error) {
        if (!(error instanceof HeavenError && error.status === 409)) throw error;
        // Dispatch won the race. Destroy only this accepted sandbox.
        box = await this.ticket(box.ticket);
      }
    }
    if (box.status.phase !== "closed" || box.status.persistence) await box.delete();
  }

  /** Delete a temporary sandbox when the callback resolves or throws. */
  async withSandbox<T>(options: SandboxCreateOptions, run: (sandbox: Sandbox) => Promise<T>): Promise<T> {
    const box = await this.create({ ...options, wait: true });
    try {
      return await run(box);
    } finally {
      await box.delete();
    }
  }

  /** Read status by stable ID or name. */
  async connect(sandbox: string, options: CallOptions = {}): Promise<Sandbox> {
    return new Sandbox(this.#client, await get(this.#client, sandboxPath(sandbox), {}, options.signal));
  }

  /** Reconnect to a lifecycle operation by ticket. */
  async ticket(ticket: string, options: CallOptions = {}): Promise<Sandbox> {
    return new Sandbox(this.#client, await get(this.#client, ticketPath(ticket), {}, options.signal, ticket));
  }

  /** Read a snapshot of each sandbox in this project. */
  async list(options: CallOptions = {}): Promise<Sandbox[]> {
    const data = await get<{ sandboxes: SandboxStatus[] }>(this.#client, SANDBOXES, {}, options.signal);
    return (data.sandboxes ?? []).map((status) => new Sandbox(this.#client, status));
  }

  /** Read the project, role and actions selected by this key. */
  project(options: CallOptions = {}): Promise<SandboxProject> {
    return get(this.#client, "/v1/project/", {}, options.signal);
  }

  /** Read project balances in microdollars. */
  wallet(options: CallOptions = {}): Promise<SandboxWallet> {
    return get(this.#client, "/v1/project/wallet", {}, options.signal);
  }
}

/** A sandbox snapshot. Its ID remains stable across stop, suspension, start and resume. */
export class Sandbox {
  readonly #client: Heaven;
  readonly #goal?: SandboxGoal;
  readonly status: SandboxStatus;
  readonly id: string;
  /** RFC 3339 creation time when listed. */
  readonly createdAt?: string;
  readonly ticket: string;
  readonly pending: boolean;

  constructor(client: Heaven, status: SandboxStatus, goal?: SandboxGoal) {
    this.#client = client;
    this.#goal = goal;
    this.status = status;
    this.id = status.sandbox;
    this.createdAt = status.created_at;
    this.ticket = status.ticket;
    this.pending = status.pending;
  }

  /**
   * Poll the ticket, leaving the server operation alone on timeout or abort.
   * A change that finished otherwise than asked throws {@link SandboxFailed}.
   */
  async wait(options: SandboxOptions = {}): Promise<Sandbox> {
    const box = await poll<Sandbox>(this, options, async (signal) =>
      new Sandbox(this.#client, await get(this.#client, ticketPath(this.ticket), {}, signal, this.ticket), this.#goal));
    const failed = this.#goal && shortfall(this.#goal, box.status);
    if (failed) throw new SandboxFailed(failed, box, this.ticket);
    return box;
  }

  async #accepted(data: SandboxStatus, goal: SandboxGoal, options: SandboxOptions): Promise<Sandbox> {
    const box = new Sandbox(this.#client, data, goal);
    return options.wait === false ? box : box.wait(options);
  }

  async #change(action: string, body: Fields, goal: SandboxGoal, options: SandboxOptions): Promise<Sandbox> {
    const data = await send<SandboxStatus>(this.#client, "POST", sandboxPath(this.id, action), body, options);
    return this.#accepted(data, goal, options);
  }

  /** Cancel this ticket while it is still queued. */
  async cancel(options: ChangeOptions = {}): Promise<Sandbox> {
    return new Sandbox(this.#client, await send(this.#client, "POST", ticketPath(this.ticket, "cancel"), {}, options));
  }

  /** Wait for this save ticket to have a verified backup. Defaults to five minutes. */
  async waitDurable(options: CallOptions & { timeoutMs?: number } = {}): Promise<Sandbox> {
    const { timeoutMs = 300_000, signal } = options;
    if (!this.ticket || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new RangeError("a save ticket and finite non-negative timeout are required");
    }
    const saved = await poll<Sandbox>(this, { timeoutMs, signal }, async signal =>
      new Sandbox(this.#client, await get(this.#client, ticketPath(this.ticket), {}, signal, this.ticket), this.#goal),
      box => {
        if (box.id !== this.id || box.ticket !== this.ticket) {
          throw new SandboxFailed("The save ticket changed while waiting for a backup", box, this.ticket);
        }
        if (box.pending) return true;
        const { outcome, persistence, checkpoint } = box.status;
        if (outcome !== "suspended" || (persistence !== "files" && persistence !== "memory") ||
            (checkpoint !== "local" && checkpoint !== "durable")) {
          throw new SandboxFailed(`Cannot use checkpoint ${checkpoint} for ticket ${this.ticket}`, box, this.ticket);
        }
        return checkpoint === "local";
      });
    const failed = this.#goal && shortfall(this.#goal, saved.status);
    if (failed) throw new SandboxFailed(failed, saved, this.ticket);
    return saved;
  }

  /** Name this disk save, including any saved credentials. Optionally wait for verification. */
  async snapshot(name: string, options: ChangeOptions & { waitForDurable?: boolean; timeoutMs?: number } = {}): Promise<SandboxSnapshot> {
    const source = options.waitForDurable ? await this.waitDurable(options) : this;
    const data = await send<SnapshotResponse>(this.#client, "POST", sandboxPath(this.id, "snapshots"), {
      snapshot: name, source_ticket: source.ticket || undefined,
    }, options);
    return snapshotReceipt(data);
  }

  /** Start an independent copy of this stopped disk, including saved credentials. */
  fork(options: SandboxOptions & { name?: string; seconds?: number } = {}): Promise<Sandbox> {
    return this.#change("fork", {
      name: options.name, seconds: options.seconds, source_ticket: this.ticket || undefined,
    }, "running", options);
  }

  /** Stop and keep the files on disk. It finishes closed, suspended, with persistence `files`. */
  stop(options: SandboxOptions = {}): Promise<Sandbox> {
    return this.#change("stop", {}, "stopped", options);
  }

  /**
   * Suspend and keep memory as well as files on a standard sandbox.
   * It finishes closed, suspended, with persistence
   * `memory`. Anything else fails the wait.
   */
  suspend(options: SandboxOptions = {}): Promise<Sandbox> {
    return this.#change("suspend", {}, "suspended", options);
  }

  /** Start a stopped sandbox with the original size and an optional lifetime. */
  start(options: SandboxStartOptions = {}): Promise<Sandbox> {
    return this.#change("start", { size: options.size, seconds: options.seconds }, "running", options);
  }

  /** Resume a suspended sandbox with the original size and an optional lifetime. */
  resume(options: SandboxStartOptions = {}): Promise<Sandbox> {
    return this.#change("resume", { size: options.size, seconds: options.seconds }, "running", options);
  }

  /** Permanently delete this sandbox. */
  async delete(options: SandboxOptions = {}): Promise<Sandbox> {
    const data = await send<SandboxStatus>(this.#client, "DELETE", sandboxPath(this.id), undefined, options);
    return this.#accepted(data, "destroyed", options);
  }

  /** The same as {@link Sandbox.delete}. */
  destroy(options: SandboxOptions = {}): Promise<Sandbox> {
    return this.delete(options);
  }

  /** Run a command. Its job ID is also the request ID for an exact retry. */
  async exec(command: string, options: SandboxOptions = {}): Promise<SandboxJob> {
    const job = options.requestId ?? newRequestId();
    segment(job, "job");
    const data = await send<JobData>(this.#client, "POST", sandboxPath(this.id, "exec"), { command, job }, { ...options, requestId: job });
    const result = new SandboxJob(this, data);
    return options.wait === false ? result : result.wait(options);
  }

  /** Read an existing command without running it again. */
  async result(job: string, options: CallOptions = {}): Promise<SandboxJob> {
    return new SandboxJob(this, await get(this.#client, sandboxPath(this.id, "jobs", segment(job, "job")), {}, options.signal, job));
  }

  /** Read a chunk of output. Continue at `next` while `pending`. */
  async logs(job: string, offset = 0, options: CallOptions = {}): Promise<SandboxLogs> {
    const data = await get<Omit<SandboxLogs, "output"> & { output?: string }>(
      this.#client, sandboxPath(this.id, "jobs", segment(job, "job"), "logs"), { offset }, options.signal, job);
    return { ...data, output: fromBase64(data.output ?? "") };
  }

  /** Send one transfer step. Keep the ticket from start. Chunks contain at most
   * 512 KiB. Commit with the completed file's SHA-256 digest. */
  async transfer(step: Record<string, unknown>, ticket?: string, data?: Uint8Array, options: CallOptions = {}) {
    if (data && data.length > 512 * 1024) throw new RangeError("Transfer chunk exceeds 512 KiB");
    const result = await send<{
      ticket: string; size: number; offset: number; committed?: boolean; digest?: string;
      executable?: boolean; directory?: boolean; entries?: string[]; data?: string;
    }>(this.#client, "POST", sandboxPath(this.id, "transfer"),
      { transfer: step, ticket, data: data && toBase64(data) }, options);
    return { ...result, data: result.data === undefined ? undefined : fromBase64(result.data) };
  }

  /** Download the exact bytes at a guest path. */
  async readFile(path: string, options: CallOptions = {}): Promise<Uint8Array> {
    return get(this.#client, sandboxPath(this.id, "files"), { path }, options.signal);
  }

  /** Write bytes to a guest path and return the byte count. */
  async writeFile(path: string, bytes: Uint8Array, options: ChangeOptions = {}): Promise<number> {
    return (await send<{ bytes: number }>(this.#client, "POST", sandboxPath(this.id, "files"), bytes, options, { path })).bytes;
  }

  /** Inspect storage charges and expiry for a saved sandbox. */
  async storage(save?: string, options: CallOptions = {}): Promise<SandboxStorage> {
    return get(this.#client, sandboxPath(this.id, "storage"), save ? { save } : {}, options.signal);
  }

  /** Quote a storage extension in seconds without applying it. */
  async quote(seconds: number, options: ChangeOptions = {}): Promise<SandboxStorage> {
    return send(this.#client, "POST", sandboxPath(this.id, "storage", "quote"), { seconds }, options);
  }

  /** Apply a reviewed storage quote by ID. */
  async extend(quote: string, options: ChangeOptions = {}): Promise<SandboxStorage> {
    return send(this.#client, "POST", sandboxPath(this.id, "storage", "extend"), { quote }, options);
  }

  /** Publish a private preview or explicitly select link or public visibility. */
  async preview(port: number, options: PreviewOptions = {}): Promise<SandboxPreview> {
    const { visibility = "private", expiresIn } = options;
    return send(this.#client, "POST", sandboxPath(this.id, "previews"), { port, visibility, expires_in: expiresIn }, options);
  }

  /** Read the active previews. */
  async previews(options: CallOptions = {}): Promise<SandboxPreview[]> {
    return (await get<{ previews: SandboxPreview[] }>(this.#client, sandboxPath(this.id, "previews"), {}, options.signal)).previews ?? [];
  }

  /** Withdraw a specific preview revision. */
  async withdraw(name: string, revision: number, options: ChangeOptions = {}): Promise<boolean> {
    return (await send<{ withdrawn: boolean }>(this.#client, "POST", sandboxPath(this.id, "previews", "withdraw"), { name, revision }, options)).withdrawn;
  }
}

/** Combined command output with a numeric exit code once finished. */
export class SandboxJob {
  readonly sandbox: Sandbox;
  readonly job: string;
  readonly pending: boolean;
  readonly exitCode?: number;
  readonly output: Uint8Array;

  constructor(sandbox: Sandbox, data: JobData) {
    this.sandbox = sandbox;
    this.job = data.job;
    this.pending = data.pending;
    this.exitCode = data.exit_code;
    this.output = fromBase64(data.output ?? "");
  }

  /** Decode combined output as UTF-8. */
  get text(): string {
    return new TextDecoder().decode(this.output);
  }

  /** Follow combined output by byte offset. Aborting stops the reader and leaves the job running. */
  async *stream(offset = 0, options: CallOptions = {}): AsyncGenerator<Uint8Array> {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError("Expected a nonnegative byte offset.");
    const signal = options.signal ?? new AbortController().signal;
    for (;;) {
      signal.throwIfAborted();
      const chunk = await this.sandbox.logs(this.job, offset, { signal });
      if (chunk.next !== offset + chunk.output.length || typeof chunk.pending !== "boolean") {
        throw new HeavenError("sandbox_failed", "Invalid job output position.", { operationId: this.job });
      }
      if (chunk.output.length) yield chunk.output;
      if (!chunk.pending) return;
      offset = chunk.next;
      await pause(signal);
    }
  }

  /** Wait for the job. Nonzero exits are returned in `exitCode`. */
  async wait(options: SandboxOptions = {}): Promise<SandboxJob> {
    const job = await poll<SandboxJob>(this, options, (signal) => this.sandbox.result(this.job, { signal }));
    if (job.exitCode == null) throw new HeavenError("sandbox_failed", "Job ended without an exit code.", { operationId: this.job });
    return job;
  }
}
