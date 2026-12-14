import { type Heaven, type ChangeOptions, type CallOptions, type Fields, newRequestId, fromBase64 } from "./client.ts";
import { HeavenError } from "./errors.ts";

/** Options shared by lifecycle changes and commands. */
export interface SandboxOptions extends ChangeOptions {
  /** Set false to detach immediately after acceptance. */
  wait?: boolean;
  /** Local wait limit in milliseconds, independent of the sandbox lifetime. Default 60 seconds. */
  timeoutMs?: number;
}

export interface SandboxCreateOptions extends SandboxOptions {
  name?: string;
  size?: string;
  seconds?: number;
}

/** A snapshot of a project's sandbox. Numeric timestamps are Unix nanoseconds. */
export interface SandboxStatus {
  sandbox: string;
  /** RFC 3339 creation time provided by list responses. */
  created_at?: string;
  name?: string;
  ticket: string;
  phase: string;
  pending: boolean;
  reason?: string;
  outcome?: string;
  checkpoint?: string;
  enqueued?: number;
  expires?: number;
  deadline?: number;
  usage?: { rate: number; held: number; charged: number; elapsed: number };
}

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

const path = "/v1/sandbox/";

async function get<T>(client: Heaven, route: string, query: Fields, signal?: AbortSignal): Promise<T> {
  try {
    return (await client.request<T>({ method: "GET", path: path + route, query, signal })).data;
  } catch (err) {
    const operationId = query.ticket ?? query.job;
    if (err instanceof HeavenError && !err.operationId && typeof operationId === "string") {
      throw new HeavenError(err.kind, err.message, { ...err, operationId, cause: err });
    }
    throw err;
  }
}

async function post<T>(client: Heaven, route: string, body: Fields | Uint8Array, options: ChangeOptions, query?: Fields): Promise<T> {
  const { signal, requestId = newRequestId() } = options;
  return (await client.request<T>({ method: "POST", path: path + route, body, query, signal, requestId })).data;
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

async function poll<T extends Sandbox | SandboxJob>(
  current: T,
  options: SandboxOptions,
  read: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (!current.pending) return current;
  const { timeoutMs = 60_000, signal: caller } = options;
  if (timeoutMs <= 0) throw new SandboxTimeout(current);
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
  try {
    while (current.pending) {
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

  /** Create and wait for running. Set `wait: false` to return after acceptance. */
  async create(options: SandboxCreateOptions = {}): Promise<Sandbox> {
    const { name, size, seconds } = options;
    const data = await post<SandboxStatus>(this.#client, "create", { name, size, seconds }, options);
    const box = new Sandbox(this.#client, data, "running");
    return options.wait === false ? box : box.wait(options);
  }

  /** Destroy a temporary sandbox when the callback resolves or throws. */
  async withSandbox<T>(options: SandboxCreateOptions, run: (sandbox: Sandbox) => Promise<T>): Promise<T> {
    const box = await this.create({ ...options, wait: true });
    try {
      return await run(box);
    } finally {
      await box.destroy();
    }
  }

  /** Read status by stable ID or name. */
  async connect(sandbox: string, options: CallOptions = {}): Promise<Sandbox> {
    return new Sandbox(this.#client, await get(this.#client, "", { sandbox }, options.signal));
  }

  /** Reconnect to a lifecycle operation by ticket. */
  async ticket(ticket: string, options: CallOptions = {}): Promise<Sandbox> {
    return new Sandbox(this.#client, await get(this.#client, "", { ticket }, options.signal));
  }

  /** Read a snapshot of each sandbox in this project. */
  async list(options: CallOptions = {}): Promise<Sandbox[]> {
    const data = await get<{ sandboxes: SandboxStatus[] }>(this.#client, "", {}, options.signal);
    return (data.sandboxes ?? []).map((status) => new Sandbox(this.#client, status));
  }

  /** Read the project, role and actions selected by this key. */
  async project(options: CallOptions = {}): Promise<SandboxProject> {
    return (await this.#client.request<SandboxProject>({ method: "GET", path: "/v1/project/", signal: options.signal })).data;
  }

  /** Read project balances in microdollars. */
  wallet(options: CallOptions = {}): Promise<SandboxWallet> {
    return get(this.#client, "wallet", {}, options.signal);
  }
}

/** A sandbox snapshot. Its ID remains stable across suspension and resume. */
export class Sandbox {
  readonly #client: Heaven;
  readonly #expected?: string;
  readonly status: SandboxStatus;
  readonly id: string;
  /** RFC 3339 creation time when listed. */
  readonly createdAt?: string;
  readonly ticket: string;
  readonly pending: boolean;

  constructor(client: Heaven, status: SandboxStatus, expected?: string) {
    this.#client = client;
    this.#expected = expected;
    this.status = status;
    this.id = status.sandbox;
    this.createdAt = status.created_at;
    this.ticket = status.ticket;
    this.pending = status.pending;
  }

  /** Poll the ticket, leaving the server operation alone on timeout or abort. */
  async wait(options: SandboxOptions = {}): Promise<Sandbox> {
    const box = await poll<Sandbox>(this, options, async (signal) =>
      new Sandbox(this.#client, await get(this.#client, "", { ticket: this.ticket }, signal), this.#expected));
    const { phase, outcome, reason } = box.status;
    const completed = this.#expected === "running" ? phase === "running" : phase === "closed" && outcome === this.#expected;
    if (this.#expected && !completed) {
      throw new HeavenError("sandbox_failed", reason || outcome || phase, { operationId: this.ticket });
    }
    return box;
  }

  async #change(route: string, body: Fields, expected: string, options: SandboxOptions): Promise<Sandbox> {
    const data = await post<SandboxStatus>(this.#client, route, { sandbox: this.id, ...body }, options);
    const box = new Sandbox(this.#client, data, expected);
    return options.wait === false ? box : box.wait(options);
  }

  /** Explicitly request cancellation of this ticket. */
  async cancel(options: ChangeOptions = {}): Promise<Sandbox> {
    const data = await post<SandboxStatus>(this.#client, "modify", { action: "cancel", ticket: this.ticket }, options);
    return new Sandbox(this.#client, data);
  }

  /** Suspend and keep a checkpoint. */
  suspend(options: SandboxOptions = {}): Promise<Sandbox> {
    return this.#change("modify", { action: "suspend" }, "suspended", options);
  }

  /** Resume with an optional new size and lifetime. */
  resume(options: Omit<SandboxCreateOptions, "name"> = {}): Promise<Sandbox> {
    return this.#change("modify", { action: "resume", size: options.size, seconds: options.seconds }, "running", options);
  }

  /** Permanently delete this sandbox. */
  destroy(options: SandboxOptions = {}): Promise<Sandbox> {
    return this.#change("delete", {}, "destroyed", options);
  }

  /** Run a command. Its job ID is also the request ID for an exact retry. */
  async exec(command: string, options: SandboxOptions = {}): Promise<SandboxJob> {
    const job = options.requestId ?? newRequestId();
    const data = await post<JobData>(this.#client, "exec", { sandbox: this.id, command, job }, { ...options, requestId: job });
    const result = new SandboxJob(this, data);
    return options.wait === false ? result : result.wait(options);
  }

  /** Read an existing command without running it again. */
  async result(job: string, options: CallOptions = {}): Promise<SandboxJob> {
    return new SandboxJob(this, await get(this.#client, "result", { sandbox: this.id, job }, options.signal));
  }

  /** Read a chunk of output. Continue at `next` while `pending`. */
  async logs(job: string, offset = 0, options: CallOptions = {}): Promise<SandboxLogs> {
    const data = await get<Omit<SandboxLogs, "output"> & { output?: string }>(
      this.#client, "logs", { sandbox: this.id, job, offset }, options.signal);
    return { ...data, output: fromBase64(data.output ?? "") };
  }

  /** Download the exact bytes at a guest path. */
  readFile(path: string, options: CallOptions = {}): Promise<Uint8Array> {
    return get(this.#client, "file", { sandbox: this.id, path }, options.signal);
  }

  /** Write bytes to a guest path and return the byte count. */
  async writeFile(path: string, bytes: Uint8Array, options: ChangeOptions = {}): Promise<number> {
    return (await post<{ bytes: number }>(this.#client, "file", bytes, options, { sandbox: this.id, path })).bytes;
  }

  /** Inspect storage charges and expiry for a saved sandbox. */
  storage(save?: string, options: CallOptions = {}): Promise<SandboxStorage> {
    return get(this.#client, "storage", save ? { sandbox: this.id, save } : { sandbox: this.id }, options.signal);
  }

  /** Quote a storage extension in seconds without applying it. */
  quote(seconds: number, options: CallOptions = {}): Promise<SandboxStorage> {
    return post(this.#client, "quote", { sandbox: this.id, seconds }, options);
  }

  /** Apply a reviewed storage quote by ID. */
  extend(quote: string, options: ChangeOptions = {}): Promise<SandboxStorage> {
    return post(this.#client, "extend", { sandbox: this.id, quote }, options);
  }

  /** Publish a private preview or explicitly select link or public visibility. */
  preview(port: number, options: PreviewOptions = {}): Promise<SandboxPreview> {
    const { visibility = "private", expiresIn } = options;
    return post(this.#client, "preview", { sandbox: this.id, port, visibility, expires_in: expiresIn }, options);
  }

  /** Read the active previews. */
  async previews(options: CallOptions = {}): Promise<SandboxPreview[]> {
    return (await get<{ previews: SandboxPreview[] }>(this.#client, "preview", { sandbox: this.id }, options.signal)).previews ?? [];
  }

  /** Withdraw a specific preview revision. */
  async withdraw(name: string, revision: number, options: ChangeOptions = {}): Promise<boolean> {
    return (await post<{ withdrawn: boolean }>(this.#client, "withdraw", { sandbox: this.id, name, revision }, options)).withdrawn;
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

  /** Wait for the job. Nonzero exits are returned in `exitCode`. */
  async wait(options: SandboxOptions = {}): Promise<SandboxJob> {
    const job = await poll<SandboxJob>(this, options, (signal) => this.sandbox.result(this.job, { signal }));
    if (job.exitCode == null) throw new HeavenError("sandbox_failed", "Job ended without an exit code.", { operationId: this.job });
    return job;
  }
}
