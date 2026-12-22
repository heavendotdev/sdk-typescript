import { type Heaven, type ChangeOptions, type CallOptions, type Fields, RECONNECT_MS, newIdempotencyKey, sleep, toBase64, fromBase64 } from "./client.ts";
import { HeavenError } from "./errors.ts";

/** What a sandbox is doing. Only `running`, `pausing`, `stopping` and `deleting` can cost money. */
export type SandboxState =
  | "queued" | "starting" | "running" | "pausing" | "stopping" | "deleting"
  | "paused" | "stopped" | "deleted" | "failed";

/** Why something is in a state that you did not ask for. Branch on `code` and show `message`. */
export interface SandboxReason {
  code: string;
  message: string;
}

/** Options of a change that can wait for its result. */
export interface SandboxOptions extends ChangeOptions {
  /** Set false to return as soon as Heaven has accepted the change. */
  wait?: boolean;
  /** How long to wait, in milliseconds. Default 5 minutes, and no limit for a command. */
  timeoutMs?: number;
}

/** When a sandbox saves itself. Nothing is ever deleted. */
export interface SandboxTimers {
  /**
   * Pause the sandbox after this long without use. A running command, typing
   * and an open connection are use. `0` means never. Without it, a new
   * sandbox takes its project's setting, which is never unless someone
   * changed it. The choice stays with the sandbox until you change it.
   */
  idleTimeoutSeconds?: number;
  /** Stop the sandbox this long after it started to run, and keep its files. `0`, the default, sets no end time. It holds for one run. */
  stopAfterSeconds?: number;
}

/** Options of a change that starts a sandbox. */
export interface SandboxStartOptions extends SandboxOptions, SandboxTimers {}

export interface SandboxForkOptions extends SandboxStartOptions {
  name?: string;
}

export interface SandboxCreateOptions extends SandboxForkOptions {
  /** `small`, `medium` or `large`. */
  size?: string;
  /** Lets the sandbox run virtual machines. Its memory cannot be saved. */
  nested?: boolean;
  /** Names and values to find the sandbox by. */
  labels?: Record<string, string>;
  /** The most that all runs of this sandbox may cost together, in millionths of a US dollar. */
  budgetMicros?: number;
  /** `off`, `integrations`, or the only hosts it may reach, such as `domains:github.com,*.example.org`. */
  outbound?: "off" | "integrations" | `domains:${string}`;
  /** Start from this snapshot. It keeps its own size, mode and outbound limits. */
  snapshot?: string;
  template?: string;
  templateDigest?: string;
}

export interface SandboxExecOptions extends SandboxOptions {
  /** The folder to run in. Default `/work`. */
  cwd?: string;
  /** Environment variables of this command. */
  env?: Record<string, string>;
  /** What the command reads from its standard input, up to 1 MiB. */
  stdin?: string | Uint8Array;
  /** Gets the output as the command writes it, and is waited for. The result has all of it as well. */
  onStdout?: (text: string) => unknown;
  /** The same for what the command prints as errors. */
  onStderr?: (text: string) => unknown;
}

/** What `upload` or `download` copied. */
export interface SandboxCopy {
  /** The number of files and links. */
  files: number;
  /** Sockets, pipes and devices, which cannot be copied. */
  skipped: string[];
  /** Files that a program wrote to during the copy. Check them. */
  changed: string[];
}

export interface SandboxListOptions extends CallOptions {
  /** Only sandboxes in this state, or in one of these. Deleted ones are only listed when you ask for them. */
  state?: SandboxState | readonly SandboxState[];
  /** Only sandboxes with all of these labels. */
  labels?: Record<string, string>;
}

/** A sandbox as the API answers it. Times are RFC 3339 and money is in millionths of a US dollar. */
export interface SandboxStatus {
  sandbox: string;
  name: string;
  state: SandboxState;
  reason: SandboxReason | null;
  /** One period from start to stop. Each create, start, resume or fork begins a new one. */
  run: string | null;
  size: string;
  nested: boolean;
  template: string | null;
  template_digest: string | null;
  labels: Record<string, string>;
  /** A second copy of the save exists. */
  protected: boolean;
  created_at: string;
  queued_at: string | null;
  queue_expires_at: string | null;
  started_at: string | null;
  stopped_at: string | null;
  stop_at: string | null;
  idle_timeout_seconds: number | null;
  idle_pause_at: string | null;
  /** What the current or last run costs. */
  cost: { per_hour_micros: number; so_far_micros: number; settled: boolean } | null;
}

/** A named copy of a sandbox's disk. */
export interface SandboxSnapshot {
  snapshot: string;
  sandbox: string;
  source_run: string;
  size: string;
  nested: boolean;
  state: "ready" | "deleted";
  bytes: number;
  created_at: string;
}

export interface SandboxProject {
  selected: string;
  /** `idle_timeout_seconds` is what a new sandbox gets without one of its own. `0` means that it never pauses by itself. */
  project: { id: string; name: string; role: string; cap_micros: number | null; idle_timeout_seconds: number };
  /** The permissions of this key. */
  actions: string[];
}

export interface SandboxWallet {
  /** The project's spending cap. Null means that it has none. */
  cap_micros: number | null;
  funded_micros: number;
  held_micros: number;
  spent_micros: number;
  available_micros: number;
  /** True when all projects of the workspace spend the same credit. */
  shared: boolean;
}

/** The current save of a stopped or paused sandbox. */
export interface SandboxStorage {
  sandbox: string;
  name: string;
  save: string;
  bytes: number;
  saved_at: string;
  charged_micros: number;
}

export interface SandboxPreview {
  name: string;
  port: number;
  visibility: "private" | "link" | "public";
  revision: number;
  active: boolean;
  pending: boolean;
  /** The address to open in a browser. For a private preview it asks people to sign in. */
  url?: string;
  /** The app's own address, for programs. For a private preview also send `heaven.previewHeaders()`. */
  origin?: string;
  expires_at?: string;
}

export interface PreviewOptions extends ChangeOptions {
  /** Default `private`. */
  visibility?: SandboxPreview["visibility"];
  /** How long the address of a `link` preview works. */
  expiresInSeconds?: number;
}

interface JobStatus {
  sandbox: string;
  job: string;
  state: SandboxJob["state"];
  reason: SandboxReason | null;
  exit_code: number | null;
  stdout: string | Uint8Array;
  stderr: string | Uint8Array;
  encoding: "utf-8" | "base64";
  truncated: boolean;
  stdout_bytes: number;
  stderr_bytes: number;
  next: string;
}

const SANDBOXES = "/v2/sandboxes";
const RUNS = "/v2/runs";
const SNAPSHOTS = "/v2/snapshots";
const SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;

// One part of a path. A value that could add a path, a query or another
// host is refused before anything is sent.
function segment(value: unknown, what: string): string {
  if (typeof value !== "string" || !SEGMENT.test(value)) {
    throw new HeavenError("invalid_request", `The ${what} ${JSON.stringify(value)} is not 1 to 64 letters, digits, dashes or underscores. Nothing was sent.`);
  }
  return value;
}

function sandboxPath(sandbox: string, ...rest: string[]): string {
  return [SANDBOXES, segment(sandbox, "sandbox"), ...rest].join("/");
}

/** What a finished change must have reached. */
type Goal = "running" | "stopped" | "paused" | "deleted";

/** States that Heaven itself is about to change. */
const WAITING = new Set<string>(["queued", "starting", "pausing", "stopping", "deleting"]);

const DEFAULT_WAIT_MS = 300_000;
const POLL_MS = 250;
/** The longest that Heaven holds an answer until there is news. */
const MAX_HOLD_SECONDS = 20;
/** The least time between two reads of output that is still being written. */
const OUTPUT_MS = 100;

/** The wait ended first. Heaven carries on, so you can call `handle.wait()` again. */
export class SandboxTimeout extends Error {
  override name = "SandboxTimeout";
  /** The sandbox or command as it was last seen. */
  readonly handle: Sandbox | SandboxJob;

  constructor(handle: Sandbox | SandboxJob, message = "The wait ended before the work did. The work carries on. Call wait() on this error's handle to go on waiting.") {
    // A start that waits for room, for example, says so.
    super(handle.reason ? `${message} Last reported: ${handle.reason.message}` : message);
    this.handle = handle;
  }
}

/** A change or a command ended without its result. */
export class SandboxFailed extends HeavenError {
  override name = "SandboxFailed";
  /** The sandbox or command as it ended. */
  readonly handle: Sandbox | SandboxJob;

  constructor(handle: Sandbox | SandboxJob, message: string) {
    super(handle instanceof Sandbox ? "sandbox_failed" : "job_failed", message,
      handle instanceof Sandbox ? { state: handle.state, run: handle.run } : { state: handle.state, job: handle.id });
    this.handle = handle;
  }
}

/** The end of a wait: the time it may take, or the caller's own signal. */
class Limit {
  readonly signal?: AbortSignal;
  readonly #end: number;
  readonly #caller?: AbortSignal;
  readonly #timeout?: AbortSignal;

  constructor(timeoutMs: number, caller: AbortSignal | undefined) {
    this.#end = performance.now() + timeoutMs;
    this.#caller = caller;
    // The longest timer is 2 ** 31 - 1 milliseconds, about 24 days.
    this.#timeout = timeoutMs > 0 && timeoutMs < 2 ** 31 ? AbortSignal.timeout(Math.ceil(timeoutMs)) : undefined;
    this.signal = caller && this.#timeout ? AbortSignal.any([caller, this.#timeout]) : (caller ?? this.#timeout);
  }

  get over(): boolean {
    return !(this.#end > performance.now());
  }

  /** Whole seconds for Heaven to hold an answer that must arrive a second before the wait ends. */
  hold(): number {
    return Math.max(0, Math.floor(Math.min(MAX_HOLD_SECONDS, (this.#end - performance.now()) / 1000 - 1)));
  }

  /** What to throw for an error during the wait. */
  explain(err: unknown, handle: Sandbox | SandboxJob): unknown {
    return this.#timeout?.aborted && !this.#caller?.aborted ? new SandboxTimeout(handle) : err;
  }
}

/**
 * Read until `done`. A read that Heaven holds goes at once, but no sooner
 * than a poll after the read before it, which began at `last`.
 */
async function poll<T extends Sandbox | SandboxJob>(
  current: T,
  done: (item: T) => boolean,
  read: (signal: AbortSignal | undefined, hold: number) => Promise<T>,
  limit: Limit,
  last = -Infinity,
): Promise<T> {
  try {
    while (!done(current)) {
      if (limit.over) throw new SandboxTimeout(current);
      const pause = limit.hold() > 0 ? POLL_MS - (performance.now() - last) : POLL_MS;
      if (pause > 0) await sleep(pause, limit.signal);
      last = performance.now();
      current = await read(limit.signal, limit.hold());
    }
    return current;
  } catch (err) {
    throw limit.explain(err, current);
  }
}

/** What a read is about, to name it if it fails, and how to wait for its answer. */
interface Read {
  run?: string;
  job?: string;
  /** How long Heaven may hold the answer. */
  hold?: number;
  /** Part of a wait that has begun, so it outlasts a lost connection. */
  waiting?: boolean;
}

async function get<T>(client: Heaven, path: string, query: Fields, signal: AbortSignal | undefined, about: Read = {}): Promise<T> {
  const { hold = 0, waiting, ...names } = about;
  try {
    return await client.request<T>({
      method: "GET", path, query: hold ? { ...query, wait_seconds: hold } : query, signal, waitMs: hold * 1000, reconnectMs: waiting ? RECONNECT_MS : 0,
    });
  } catch (err) {
    throw err instanceof HeavenError ? new HeavenError(err.code, err.message, { ...err, ...names, cause: err }) : err;
  }
}

function post<T>(client: Heaven, path: string, body: Fields | Uint8Array, options: ChangeOptions, query?: Fields): Promise<T> {
  const { signal, idempotencyKey } = options;
  return client.request<T>({ method: "POST", path, body, query, signal, idempotencyKey });
}

/** The settings of a sandbox as the API takes them. */
function timers({ idleTimeoutSeconds, stopAfterSeconds }: SandboxTimers): Fields {
  return { idle_timeout_seconds: idleTimeoutSeconds, stop_after_seconds: stopAfterSeconds };
}

/** Add the app's own address if the answer lacks it. A private preview's `url` is the page that signs people in first. */
function withOrigin(preview: SandboxPreview): SandboxPreview {
  if (preview.origin || !preview.url) return preview;
  const url = new URL(preview.url);
  const host = preview.visibility === "private" ? url.searchParams.get("host") : url.host;
  return host ? { ...preview, origin: "https://" + host } : preview;
}

/**
 * Send the request for a new sandbox. An abort must not lose the ID of a
 * sandbox that is being made, so the answer gets 10 more seconds.
 */
async function accepted(client: Heaven, path: string, body: Fields, options: SandboxOptions): Promise<Sandbox> {
  const { signal, idempotencyKey } = options;
  signal?.throwIfAborted();
  const late = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const aborted = () => { timer = setTimeout(() => late.abort(signal!.reason), 10_000); };
  signal?.addEventListener("abort", aborted, { once: true });
  try {
    return new Sandbox(client, await post<SandboxStatus>(client, path, body, { idempotencyKey, signal: late.signal }), "running");
  } finally {
    signal?.removeEventListener("abort", aborted);
    clearTimeout(timer);
  }
}

/**
 * Wait for a new sandbox to run. If it does not, delete it. Otherwise it
 * could go on or start later, and cost money unnoticed.
 */
async function started(box: Sandbox, options: SandboxOptions): Promise<Sandbox> {
  // A request that repeats an earlier key can answer a sandbox with work in it.
  const unused = options.idempotencyKey === undefined || WAITING.has(box.state);
  try {
    options.signal?.throwIfAborted();
    return await box.wait(options);
  } catch (err) {
    const ended = err instanceof SandboxFailed && (err.state === "deleted" || err.state === "failed");
    if (!unused || ended) throw err;
    try {
      await box.delete({ wait: false });
    } catch (cause) {
      throw new HeavenError("cleanup_failed", `Sandbox ${box.id} did not start, and deleting it failed. It can still start and cost money, so delete it by that ID.`, { run: box.run, cause });
    }
    if (err instanceof SandboxTimeout) {
      throw new SandboxTimeout(err.handle, "The sandbox did not start in time, so it was deleted. Set a longer timeoutMs, or use wait: false to keep it in the queue.");
    }
    throw err;
  }
}

/** The sandboxes of the project that the key belongs to. */
export class Sandboxes {
  readonly #client: Heaven;

  constructor(client: Heaven) {
    this.#client = client;
  }

  /**
   * Create a sandbox and wait until it runs. If it does not start in time,
   * it is deleted and this throws. Set `wait: false` to get the sandbox as
   * soon as Heaven has accepted it, and to delete it yourself.
   */
  async create(options: SandboxCreateOptions = {}): Promise<Sandbox> {
    const box = await accepted(this.#client, SANDBOXES, {
      name: options.name, size: options.size, nested: options.nested, labels: options.labels, outbound: options.outbound,
      ...timers(options), budget_micros: options.budgetMicros,
      snapshot: options.snapshot, template: options.template, template_digest: options.templateDigest,
    }, options);
    return options.wait === false ? box : started(box, options);
  }

  /** Create a sandbox, run the callback with it and delete it, whatever happens. */
  withSandbox<T>(run: (sandbox: Sandbox) => Promise<T>): Promise<T>;
  withSandbox<T>(options: SandboxCreateOptions, run: (sandbox: Sandbox) => Promise<T>): Promise<T>;
  async withSandbox<T>(...args: [(sandbox: Sandbox) => Promise<T>] | [SandboxCreateOptions, (sandbox: Sandbox) => Promise<T>]): Promise<T> {
    const [options, run] = args.length === 1 ? [{}, args[0]] : args;
    const box = await this.create({ ...options, wait: true });
    try {
      return await run(box);
    } finally {
      await box.delete();
    }
  }

  /**
   * Run each command in its own sandbox and return the results in the same
   * order. A command that exits with an error is a result. Any other error
   * starts no more sandboxes and is thrown once the running ones are
   * deleted. `timeoutMs` applies to each start and each command.
   */
  async runBatch(commands: readonly string[], options: Omit<SandboxCreateOptions, "name" | "idempotencyKey" | "wait"> & { maxConcurrency: number }): Promise<SandboxJob[]> {
    const { maxConcurrency, ...create } = options;
    const { timeoutMs, signal } = create;
    if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) throw new RangeError("maxConcurrency must be a whole number from 1 up.");
    if (!Array.isArray(commands) || commands.some(c => typeof c !== "string" || !c.trim())) {
      throw new TypeError("Pass an array of commands, none of them empty.");
    }
    const items = [...commands];
    const results: SandboxJob[] = [];
    let next = 0;
    let stopped = false;
    const worker = async () => {
      try {
        while (!stopped && next < items.length) {
          const index = next++;
          await this.withSandbox(create, async (box) => {
            results[index] = await box.exec(items[index]!, { timeoutMs, signal });
          });
        }
      } catch (error) {
        stopped = true;
        throw error;
      }
    };
    const settled = await Promise.allSettled(Array.from({ length: Math.min(maxConcurrency, items.length) }, worker));
    for (const result of settled) if (result.status === "rejected") throw result.reason;
    return results;
  }

  /** Read a sandbox by its ID or name. */
  async get(sandbox: string, options: CallOptions = {}): Promise<Sandbox> {
    return new Sandbox(this.#client, await get(this.#client, sandboxPath(sandbox), {}, options.signal));
  }

  /** Read one run of a sandbox, such as one that you started before your program restarted. */
  async getRun(run: string, options: CallOptions = {}): Promise<Sandbox> {
    return new Sandbox(this.#client, await get(this.#client, `${RUNS}/${segment(run, "run")}`, {}, options.signal, { run }));
  }

  /** Read the project's sandboxes, newest first. */
  async list(options: SandboxListOptions = {}): Promise<Sandbox[]> {
    const { state, labels = {}, signal } = options;
    const label = Object.entries(labels).map(([name, value]) => `${name}:${value}`).join(",");
    const boxes: Sandbox[] = [];
    let cursor: string | null | undefined;
    do {
      const page: { sandboxes: SandboxStatus[]; next_cursor: string | null } = await get(this.#client, SANDBOXES,
        { state: state && [state].flat().join(","), label: label || undefined, limit: 200, cursor }, signal);
      boxes.push(...page.sandboxes.map((status) => new Sandbox(this.#client, status)));
      cursor = page.next_cursor;
    } while (cursor);
    return boxes;
  }

  /** Read the project and what this key may do in it. */
  project(options: CallOptions = {}): Promise<SandboxProject> {
    return get(this.#client, "/v2/project", {}, options.signal);
  }

  /** Read the project's credit. */
  wallet(options: CallOptions = {}): Promise<SandboxWallet> {
    return get(this.#client, "/v2/project/wallet", {}, options.signal);
  }

  /** List the project's snapshots. */
  async snapshots(options: CallOptions = {}): Promise<SandboxSnapshot[]> {
    return (await get<{ snapshots: SandboxSnapshot[] }>(this.#client, SNAPSHOTS, {}, options.signal)).snapshots;
  }

  /** Delete a snapshot. Sandboxes that started from it keep their disks. Its name cannot be used again. */
  deleteSnapshot(name: string, options: ChangeOptions = {}): Promise<SandboxSnapshot> {
    const { signal, idempotencyKey } = options;
    return this.#client.request({ method: "DELETE", path: `${SNAPSHOTS}/${segment(name, "snapshot")}`, signal, idempotencyKey });
  }
}

/** A sandbox as it was when it was read. Every change returns a new one. */
export class Sandbox {
  readonly #client: Heaven;
  readonly #goal?: Goal;
  /** The whole answer of the API. */
  readonly status: SandboxStatus;
  /** The ID, which never changes. A deleted sandbox's name can be used again. */
  readonly id: string;
  readonly name: string;
  readonly state: SandboxState;
  /** Why it is in this state, if you did not ask for that. */
  readonly reason?: SandboxReason;
  /** The current or last run. */
  readonly run?: string;
  readonly labels: Record<string, string>;
  readonly createdAt: string;

  constructor(client: Heaven, status: SandboxStatus, goal?: Goal) {
    this.#client = client;
    this.#goal = goal;
    this.status = status;
    this.id = status.sandbox;
    this.name = status.name;
    this.state = status.state;
    this.reason = status.reason ?? undefined;
    this.run = status.run ?? undefined;
    this.labels = status.labels;
    this.createdAt = status.created_at;
  }

  /**
   * Wait until the change that returned this sandbox is done. Throws
   * {@link SandboxFailed} if it ended in another way, and
   * {@link SandboxTimeout} after `timeoutMs`. Neither stops the work.
   */
  wait(options: CallOptions & { timeoutMs?: number } = {}): Promise<Sandbox> {
    return this.#wait(new Limit(options.timeoutMs ?? DEFAULT_WAIT_MS, options.signal));
  }

  async #wait(limit: Limit, last?: number): Promise<Sandbox> {
    const goal = this.#goal;
    const box = await poll<Sandbox>(this, item => !WAITING.has(item.state), async (signal, hold) =>
      new Sandbox(this.#client, await get(this.#client, `${RUNS}/${segment(this.run, "run")}`, {}, signal, { run: this.run, hold, waiting: true }), goal),
    limit, last);
    // A sandbox that never started left nothing to delete.
    if (goal && box.state !== goal && !(goal === "deleted" && box.state === "failed")) {
      throw new SandboxFailed(box, `Sandbox ${box.id} is ${box.state}, not ${goal}.${box.reason ? " " + box.reason.message : ""}`);
    }
    return box;
  }

  async #change(action: string, body: Fields, goal: Goal, options: SandboxOptions): Promise<Sandbox> {
    const box = new Sandbox(this.#client, await post<SandboxStatus>(this.#client, sandboxPath(this.id, action), body, options), goal);
    return options.wait === false ? box : box.wait(options);
  }

  /**
   * Start a stopped sandbox from its files. A paused one is refused with
   * `memory_saved` unless you set `discardMemory`, because its saved programs
   * would be lost.
   */
  start(options: SandboxStartOptions & { discardMemory?: boolean } = {}): Promise<Sandbox> {
    return this.#change("start", { ...timers(options), discard_memory: options.discardMemory }, "running", options);
  }

  /** Stop the sandbox and keep its files. Its programs end, and so does the charge. */
  stop(options: SandboxOptions = {}): Promise<Sandbox> {
    return this.#change("stop", {}, "stopped", options);
  }

  /** Keep the sandbox's memory, programs and files, and end the charge. A nested sandbox can only stop. */
  pause(options: SandboxOptions = {}): Promise<Sandbox> {
    return this.#change("pause", {}, "paused", options);
  }

  /** Continue a paused sandbox where it left off. */
  resume(options: SandboxStartOptions = {}): Promise<Sandbox> {
    return this.#change("resume", timers(options), "running", options);
  }

  /**
   * Change when this sandbox pauses or stops by itself, at any time. What you
   * leave out stays as it is. 0 turns that one off.
   */
  async update(settings: SandboxTimers, options: ChangeOptions = {}): Promise<Sandbox> {
    const { signal, idempotencyKey } = options;
    return new Sandbox(this.#client, await this.#client.request<SandboxStatus>({
      method: "PATCH", path: sandboxPath(this.id), body: timers(settings), signal, idempotencyKey,
    }));
  }

  /** Start a new sandbox from the files of this stopped one, including any credentials on its disk. Like create, it leaves nothing behind when it fails. */
  async fork(options: SandboxForkOptions = {}): Promise<Sandbox> {
    const box = await accepted(this.#client, sandboxPath(this.id, "fork"),
      { name: options.name, ...timers(options), source_run: this.run }, options);
    return options.wait === false ? box : started(box, options);
  }

  /** Cancel this start while it is queued. A sandbox with a save keeps it. */
  async cancel(options: ChangeOptions = {}): Promise<Sandbox> {
    return new Sandbox(this.#client, await post(this.#client, `${RUNS}/${segment(this.run, "run")}/cancel`, {}, options));
  }

  /** Delete the sandbox with its files, memory and command output. This cannot be undone. */
  async delete(options: SandboxOptions = {}): Promise<Sandbox> {
    const { timeoutMs = DEFAULT_WAIT_MS, signal, idempotencyKey } = options;
    const limit = new Limit(timeoutMs, signal);
    const hold = options.wait === false ? 0 : limit.hold();
    const sent = performance.now();
    const status = await this.#client.request<SandboxStatus>({
      method: "DELETE", path: sandboxPath(this.id), query: { wait_seconds: hold || undefined }, waitMs: hold * 1000, signal, idempotencyKey,
    });
    const box = new Sandbox(this.#client, status, "deleted");
    return options.wait === false ? box : box.#wait(limit, sent);
  }

  /**
   * Give the disk of this stopped or paused sandbox a name, to start new
   * sandboxes from. It includes any credentials on the disk. This waits
   * for the save to be copied, for up to `timeoutMs`.
   */
  async snapshot(name: string, options: ChangeOptions & { timeoutMs?: number } = {}): Promise<SandboxSnapshot> {
    const { idempotencyKey = newIdempotencyKey(), timeoutMs = DEFAULT_WAIT_MS, signal: caller } = options;
    if (!(timeoutMs > 0)) throw new SandboxTimeout(this);
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
    try {
      const source = await this.wait({ timeoutMs, signal });
      for (;;) {
        try {
          return await post<SandboxSnapshot>(this.#client, sandboxPath(this.id, "snapshots"),
            { snapshot: name, source_run: source.run }, { idempotencyKey, signal });
        } catch (err) {
          if (!(err instanceof HeavenError) || err.code !== "snapshot_uploading") throw err;
          await sleep((err.retryAfterSeconds ?? 1) * 1000, signal);
        }
      }
    } catch (err) {
      if (timeout.aborted && !caller?.aborted) throw new SandboxTimeout(this);
      throw err;
    }
  }

  /**
   * Run a bash command as root and wait until it ends. Its exit code is in
   * the result, whatever it is. The command has no time limit: `timeoutMs`
   * and `signal` only end the wait, and `cancel` on the job ends the
   * command. A lost connection does not stop it or run it twice.
   *
   * ```ts
   * const job = await box.exec("npm test", {
   *   cwd: "/work/app", env: { CI: "1" }, onStdout: (text) => process.stdout.write(text),
   * });
   * ```
   */
  async exec(command: string, options: SandboxExecOptions = {}): Promise<SandboxJob> {
    const { cwd, env, stdin, onStdout, onStderr, timeoutMs = Infinity, signal, idempotencyKey = newIdempotencyKey() } = options;
    const live = onStdout !== undefined || onStderr !== undefined;
    if (live && options.wait === false) throw new TypeError("onStdout and onStderr need the wait. With wait: false, read the output with job.stream().");
    segment(idempotencyKey, "idempotency key");
    const limit = new Limit(timeoutMs, signal);
    // A short wait in the first request gets most commands done in one. What
    // takes longer is read by its job ID, which no lost answer can repeat.
    const hold = options.wait === false || live ? 0 : Math.min(1, limit.hold());
    const input = typeof stdin === "string" ? { stdin } : stdin && { stdin: toBase64(stdin), encoding: "base64" };
    const sent = performance.now();
    const job = new SandboxJob(this.#client, this, await this.#client.request<JobStatus>({
      method: "POST", path: sandboxPath(this.id, "exec"), body: { command, cwd, env, ...input, wait_seconds: hold || undefined },
      waitMs: hold * 1000, signal, idempotencyKey,
    }));
    if (options.wait === false) return job;
    return live ? finished(await collect(this.#client, job, limit, options)) : waitJob(this.#client, job, limit, sent);
  }

  /** Read a command by its job ID. This never runs it again. */
  result(job: string, options: CallOptions = {}): Promise<SandboxJob> {
    return readJob(this.#client, this, job, options.signal);
  }

  /**
   * Read only what a command printed after `after`, which is the `next` of an
   * earlier read. One read can have less than everything, also after the
   * command has ended. `stream` on the job reads it all.
   */
  async logs(job: string, after?: string, options: CallOptions = {}): Promise<SandboxJob> {
    return new SandboxJob(this.#client, this, await get(this.#client, sandboxPath(this.id, "jobs", segment(job, "job"), "logs"), { after }, options.signal, { job }));
  }

  /**
   * Copy a file or a whole folder into the sandbox, of any size. `remote` is
   * its new path, and a relative one starts in `/work`. Links and
   * permissions are kept. Files of the same name are replaced and others
   * stay. Nothing changes until all of it has arrived.
   */
  async upload(local: string, remote: string, options: CallOptions = {}): Promise<SandboxCopy> {
    const { upload } = await import("./folder.ts");
    return upload(this.#client, sandboxPath(this.id, "transfer"), local, remote, options.signal);
  }

  /**
   * Copy a file or a whole folder out of the sandbox, of any size. `local`
   * is its new path. Links and permissions are kept, and nothing is ever
   * written outside `local`. Files of the same name are replaced and others
   * stay. Nothing changes until all of it has arrived.
   */
  async download(remote: string, local: string, options: CallOptions = {}): Promise<SandboxCopy> {
    const { download } = await import("./folder.ts");
    return download(this.#client, sandboxPath(this.id, "transfer"), remote, local, options.signal);
  }

  /** Read a file of up to 1 MiB. */
  readFile(path: string, options: CallOptions = {}): Promise<Uint8Array> {
    return get(this.#client, sandboxPath(this.id, "files"), { path }, options.signal);
  }

  /** Read a text file of up to 1 MiB. */
  async readText(path: string, options: CallOptions = {}): Promise<string> {
    return new TextDecoder().decode(await this.readFile(path, options));
  }

  /** Write a file of up to 1 MiB and return its size in bytes. Its folder must exist. */
  async writeFile(path: string, content: string | Uint8Array, options: ChangeOptions = {}): Promise<number> {
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
    return (await post<{ bytes: number }>(this.#client, sandboxPath(this.id, "files"), bytes, options, { path })).bytes;
  }

  /**
   * Send one step of a transfer yourself. `upload` and `download` do all of
   * them for you. Pass the `run` that the start step returned to every later
   * step. A chunk has up to 512 KiB. Commit with the SHA-256 digest of the
   * whole file.
   */
  async transfer(step: Record<string, unknown>, run?: string, data?: Uint8Array, options: CallOptions = {}) {
    if (data && data.length > 512 * 1024) throw new RangeError("A chunk has up to 512 KiB.");
    const result = await post<{
      run: string; size: number; offset: number; committed?: boolean; digest?: string;
      executable?: boolean; directory?: boolean; entries?: string[]; data?: string;
    }>(this.#client, sandboxPath(this.id, "transfer"), { transfer: step, run, data: data && toBase64(data) }, options);
    return { ...result, data: result.data === undefined ? undefined : fromBase64(result.data) };
  }

  /** Read the size and time of the sandbox's save. */
  storage(options: CallOptions = {}): Promise<SandboxStorage> {
    return get(this.#client, sandboxPath(this.id, "storage"), {}, options.signal);
  }

  /**
   * Get a web address for a port. The app must listen on 0.0.0.0. Only people
   * in the project can open it unless you choose `link` or `public`. A
   * program opens `origin` with `heaven.previewHeaders()`.
   */
  async preview(port: number, options: PreviewOptions = {}): Promise<SandboxPreview> {
    const { visibility = "private", expiresInSeconds } = options;
    return withOrigin(await post(this.#client, sandboxPath(this.id, "previews"), { port, visibility, expires_in_seconds: expiresInSeconds }, options));
  }

  /** List the sandbox's web previews. */
  async previews(options: CallOptions = {}): Promise<SandboxPreview[]> {
    return (await get<{ previews: SandboxPreview[] }>(this.#client, sandboxPath(this.id, "previews"), {}, options.signal)).previews.map(withOrigin);
  }

  /** Close a web preview, if `revision` is still its current one. */
  async withdraw(name: string, revision: number, options: ChangeOptions = {}): Promise<boolean> {
    return (await post<{ withdrawn: boolean }>(this.#client, sandboxPath(this.id, "previews", "withdraw"), { name, revision }, options)).withdrawn;
  }
}

/** A command as it was when it was read. */
export class SandboxJob {
  readonly #client: Heaven;
  readonly sandbox: Sandbox;
  readonly id: string;
  /** `cancelled` also when the sandbox was stopped. `unknown` means that Heaven lost the result. It never runs the command again. */
  readonly state: "running" | "finished" | "cancelled" | "unknown";
  /** Why the command ended, if the exit code does not say: `out_of_memory`, `sandbox_stopped` or `result_lost`. */
  readonly reason?: SandboxReason;
  /** Set once the command has ended. */
  readonly exitCode?: number;
  /** What the command printed. Bytes that are not text are replaced. */
  readonly stdout: string;
  readonly stderr: string;
  /** The same output, byte for byte. */
  readonly stdoutRaw: Uint8Array;
  readonly stderrRaw: Uint8Array;
  /** Some of the output is missing. Heaven keeps the first 2 MiB and the last 6 MiB of a command. */
  readonly truncated: boolean;
  /** Pass it to `logs` or `stream` to read only what comes after this. */
  readonly next: string;

  constructor(client: Heaven, sandbox: Sandbox, status: JobStatus, text?: Decoders) {
    this.#client = client;
    this.sandbox = sandbox;
    this.id = status.job;
    this.state = status.state;
    this.reason = status.reason ?? undefined;
    this.exitCode = status.exit_code ?? undefined;
    this.stdoutRaw = bytes(status, "stdout");
    this.stderrRaw = bytes(status, "stderr");
    this.stdout = text ? text.stdout.decode(this.stdoutRaw, { stream: true }) : new TextDecoder().decode(this.stdoutRaw);
    this.stderr = text ? text.stderr.decode(this.stderrRaw, { stream: true }) : new TextDecoder().decode(this.stderrRaw);
    this.truncated = status.truncated;
    this.next = status.next;
  }

  /** Wait until the command ends. There is no time limit unless you set `timeoutMs`. Ending the wait leaves the command running. */
  wait(options: CallOptions & { timeoutMs?: number } = {}): Promise<SandboxJob> {
    return waitJob(this.#client, this, new Limit(options.timeoutMs ?? Infinity, options.signal));
  }

  /**
   * Follow the output as the command writes it, until it ends. Each item
   * holds only what is new. After a lost connection it goes on where it was.
   * Pass the `next` of an earlier read to go on from there.
   *
   * ```ts
   * const job = await box.exec("npm test", { wait: false });
   * for await (const { stdout, stderr } of job.stream()) process.stdout.write(stdout + stderr);
   * const { exitCode } = await job.wait();
   * ```
   */
  async *stream(after?: string, options: CallOptions = {}): AsyncGenerator<SandboxJob> {
    const text = decoders();
    for await (const status of follow(this.#client, this, after, new Limit(Infinity, options.signal))) {
      const chunk = new SandboxJob(this.#client, this.sandbox, status, text);
      if (chunk.stdoutRaw.length || chunk.stderrRaw.length) yield chunk;
    }
  }

  /**
   * End the command and everything it started, and wait until it has ended.
   * What is left after 10 seconds is killed, or at once with `force`. A
   * command that had already ended keeps its result.
   */
  async cancel(options: CallOptions & { force?: boolean; wait?: boolean; timeoutMs?: number } = {}): Promise<SandboxJob> {
    const { force, wait, timeoutMs = DEFAULT_WAIT_MS, signal } = options;
    const limit = new Limit(timeoutMs, signal);
    const hold = wait === false ? 0 : limit.hold();
    const sent = performance.now();
    const job = new SandboxJob(this.#client, this.sandbox, await this.#client.request<JobStatus>({
      method: "POST", path: sandboxPath(this.sandbox.id, "jobs", segment(this.id, "job"), "cancel"),
      body: { force, wait_seconds: hold || undefined }, waitMs: hold * 1000, signal,
    }));
    return wait === false ? job : pollJob(this.#client, job, limit, sent);
  }
}

/** Text can be split between two reads in the middle of a character. */
interface Decoders {
  stdout: TextDecoder;
  stderr: TextDecoder;
}

function decoders(): Decoders {
  return { stdout: new TextDecoder(), stderr: new TextDecoder() };
}

function bytes(status: JobStatus, stream: "stdout" | "stderr"): Uint8Array {
  const text = status[stream];
  if (text instanceof Uint8Array) return text;
  return status.encoding === "base64" ? fromBase64(text) : new TextEncoder().encode(text);
}

function join(parts: Uint8Array[]): Uint8Array {
  const all = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}

async function readJob(client: Heaven, box: Sandbox, job: string, signal: AbortSignal | undefined, about: Read = {}): Promise<SandboxJob> {
  return new SandboxJob(client, box, await get(client, sandboxPath(box.id, "jobs", segment(job, "job")), {}, signal, { ...about, job }));
}

function pollJob(client: Heaven, current: SandboxJob, limit: Limit, last?: number): Promise<SandboxJob> {
  return poll<SandboxJob>(current, item => item.state !== "running",
    (signal, hold) => readJob(client, current.sandbox, current.id, signal, { hold, waiting: true }), limit, last);
}

async function waitJob(client: Heaven, current: SandboxJob, limit: Limit, last?: number): Promise<SandboxJob> {
  const job = await pollJob(client, current, limit, last);
  return finished(job.truncated ? await whole(client, job, limit) : job);
}

function finished(job: SandboxJob): SandboxJob {
  if (job.exitCode === undefined) {
    throw new SandboxFailed(job, `Command ${job.id} has no exit code. ${job.reason?.message ?? `Its state is ${job.state}.`}`);
  }
  return job;
}

/** One answer has up to 1 MiB of a command's output. While its sandbox runs, the logs have up to 8 MiB. */
async function whole(client: Heaven, job: SandboxJob, limit: Limit): Promise<SandboxJob> {
  try {
    const all = await collect(client, job, limit);
    const size = (item: SandboxJob) => item.stdoutRaw.length + item.stderrRaw.length;
    return size(all) > size(job) ? all : job;
  } catch (err) {
    // The result is known, and says that some output is missing.
    if (err instanceof HeavenError || err instanceof SandboxTimeout) return job;
    throw err;
  }
}

/** Read all output to the end of a command, and pass it on as it comes. */
async function collect(client: Heaven, job: SandboxJob, limit: Limit, on: Pick<SandboxExecOptions, "onStdout" | "onStderr"> = {}): Promise<SandboxJob> {
  const text = decoders();
  const stdout: Uint8Array[] = [], stderr: Uint8Array[] = [];
  let truncated = false;
  let last: JobStatus | undefined;
  for await (const status of follow(client, job, undefined, limit)) {
    const chunk = new SandboxJob(client, job.sandbox, status, text);
    stdout.push(chunk.stdoutRaw);
    stderr.push(chunk.stderrRaw);
    truncated ||= chunk.truncated;
    last = status;
    if (chunk.stdout) await on.onStdout?.(chunk.stdout);
    if (chunk.stderr) await on.onStderr?.(chunk.stderr);
  }
  return new SandboxJob(client, job.sandbox, { ...last!, stdout: join(stdout), stderr: join(stderr), truncated });
}

/**
 * Every answer about a command's output after `after`, until it has ended
 * and nothing is left. A lost answer is asked for again from the same place.
 */
async function* follow(client: Heaven, job: SandboxJob, after: string | undefined, limit: Limit): AsyncGenerator<JobStatus> {
  const path = sandboxPath(job.sandbox.id, "jobs", segment(job.id, "job"), "logs");
  // What is left to read is only known for a read from the start.
  let seen = after === undefined ? 0 : NaN;
  for (;;) {
    if (limit.over) throw new SandboxTimeout(job);
    const began = performance.now();
    let status: JobStatus;
    try {
      status = await get<JobStatus>(client, path, { after }, limit.signal, { job: job.id, hold: limit.hold(), waiting: true });
    } catch (err) {
      throw limit.explain(err, job);
    }
    yield status;
    const size = bytes(status, "stdout").length + bytes(status, "stderr").length;
    seen += size;
    const ended = status.state !== "running";
    if (ended && (size === 0 || seen === status.stdout_bytes + status.stderr_bytes)) return;
    after = status.next;
    // Output often comes in many small pieces. An answer without any was not held.
    const pause = (ended || size > 64 * 1024 ? 0 : size ? OUTPUT_MS : POLL_MS) - (performance.now() - began);
    if (pause > 0) await sleep(pause, limit.signal).catch((err: unknown) => { throw limit.explain(err, job); });
  }
}
