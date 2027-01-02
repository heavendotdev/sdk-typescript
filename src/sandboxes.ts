import { type Change, type Heaven, type ChangeOptions, type CallOptions, RECONNECT_MS, fromBase64, newIdempotencyKey, noAnswer, pages, said, sleep } from "./client.ts";
import * as contract from "./contract.ts";
import { type ErrorDetails, HeavenError } from "./errors.ts";
import { SandboxFs } from "./fs.ts";
import { JobInput, type SandboxInput, type SandboxInputOptions, inputChannel } from "./input.ts";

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

/** What {@link Sandbox.update} changes. What you leave out stays as it is. */
export interface SandboxUpdate extends SandboxTimers {
  /** The labels to change. A value sets that label and `""` removes it. The other labels stay. */
  labels?: Record<string, string>;
}

/** Options of a change that starts a sandbox. */
export interface SandboxStartOptions extends SandboxOptions, SandboxTimers {
  /**
   * How long Heaven may keep the start waiting for room, 1 to 86400 seconds.
   * Then the start ends with the reason `queue_expired`, nothing is charged
   * and the change throws {@link SandboxFailed}. The sandbox stays as it was.
   * Without it, Heaven waits up to 24 hours, as before. `timeoutMs` is only
   * how long the call waits, and when it ends first the call throws
   * {@link SandboxTimeout}.
   */
  queueTimeoutSeconds?: number;
}

export interface SandboxForkOptions extends SandboxStartOptions {
  name?: string;
  /**
   * Names and values to find the sandbox by. For a fork these are all of
   * the copy's labels, and `{}` or none give it none, as before. With
   * `copyLabels` they change the original's instead.
   */
  labels?: Record<string, string>;
  /**
   * Give the copy the original's labels as Heaven accepts the fork. Then
   * `labels` changes them: a value sets a label and `""` leaves one out. A
   * repeat with the same idempotency key gets the same copy with the same
   * labels, even after the original's changed. It needs the status
   * permission.
   */
  copyLabels?: boolean;
}

export interface SandboxCreateOptions extends Omit<SandboxForkOptions, "copyLabels"> {
  /** `small`, `medium` or `large`. */
  size?: string;
  /** Lets the sandbox run virtual machines. Its memory cannot be saved. */
  nested?: boolean;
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
  /** All that the command reads from its standard input, up to 1 MiB. For more, or to answer the command while it runs, use `stdinOpen`. */
  stdin?: string | Uint8Array;
  /**
   * Keep the command's standard input open, for `writeStdin` and
   * `closeStdin` on the job. It needs `wait: false`, because the command
   * can wait for input before it ends. Not together with `stdin`.
   */
  stdinOpen?: boolean;
  /**
   * With `stdinOpen`, cancel the command when no write arrives for this
   * long before `closeStdin`, 1 to 86400 seconds, so that it never takes
   * half of its input for all of it. `stdinStatus` counts as a write. The
   * job's `state` is then `cancelled`, also when the command had time to
   * exit with a code of its own, even 0.
   */
  stdinTimeoutSeconds?: number;
  /**
   * Cancel the command if it still runs this long after it started, 1 to
   * 86400 seconds, also while nobody waits for it. Its `state` is then
   * `cancelled` with the reason `execution_timeout`, and it keeps its output
   * and its real `exitCode`. That can be 0, so check that `state` is
   * `finished` before you trust it. Without this, the command has no time
   * limit. `timeoutMs` only ends the wait.
   */
  executionTimeoutSeconds?: number;
  /** Gets the output as the command writes it, and is waited for. The result has all of it as well. */
  onStdout?: (text: string) => unknown;
  /** The same for what the command prints as errors. */
  onStderr?: (text: string) => unknown;
}

/** What `upload` or `download` copied. */
export interface SandboxCopy {
  /** The number of files and links. */
  files: number;
  /** Sockets, pipes and devices, which cannot be copied, and after a download names that this computer cannot tell from an earlier one, such as `readme` after `README`. */
  skipped: string[];
  /** Files that a program wrote to during the copy. Check them. */
  changed: string[];
}

/**
 * Where a command is, to go on with it in another program or language.
 * Save it as JSON. It holds no key and no address, so whoever reads it
 * needs a key of their own.
 */
export interface SandboxJobReference {
  /** The sandbox's ID. */
  sandbox: string;
  /** The command's job ID. */
  job: string;
  /** The `next` of the last output that you used. Without it, or when it is null or empty, `stream` begins at the start. */
  after?: string | null;
}

/** A command in the list of a sandbox's commands. */
export interface SandboxJobSummary {
  /** The job ID, for `box.jobs.get`. */
  id: string;
  /** When Heaven received the command, as an RFC 3339 time. */
  submittedAt: string;
  /** True when the command is so old that Heaven no longer keeps its output. */
  expired: boolean;
}

export interface SandboxJobGetOptions extends CallOptions {
  /** The `next` of the last output that you used, where `stream` then begins. Without it, or when it is null or empty, that is the start. */
  after?: string | null;
}

/** What `getOrCreate` found or made. */
export interface SandboxGetOrCreateResult {
  sandbox: Sandbox;
  /** False for a sandbox that was already there, in whatever state it is. */
  created: boolean;
}

export interface SandboxListOptions extends CallOptions {
  /** Only sandboxes in this state, or in one of these. Deleted ones are only listed when you ask for them. */
  state?: SandboxState | readonly SandboxState[];
  /** Only sandboxes with all of these labels. */
  labels?: Record<string, string>;
}

/** A sandbox as the API answers it. Times are RFC 3339 and money is in millionths of a US dollar. */
export interface SandboxStatus extends contract.Sandbox {
  state: SandboxState;
  /** One period from start to stop. Each create, start, resume or fork begins a new one. */
  run: string | null;
  /**
   * When it last restarted from the inside during this run, for example
   * with `reboot`. Null if it has not, and missing from a Heaven that does
   * not say. A start or resume begins a run without one.
   */
  restarted_at?: string | null;
  /** What the current or last run costs. */
  cost: contract.Cost | null;
}

/** A named copy of a sandbox's disk. */
export interface SandboxSnapshot extends contract.Snapshot {
  state: "ready" | "deleted" | "lost";
}

export interface SandboxProject extends Pick<contract.ProjectInfo, "selected" | "project" | "actions"> {
  /** `idle_timeout_seconds` is what a new sandbox gets without one of its own. `0` means that it never pauses by itself. */
  project: contract.Project;
  /** The permissions of this key. */
  actions: string[];
}

export interface SandboxWallet extends contract.Wallet {
  /** The project's spending cap. Null means that it has none. */
  cap_micros: number | null;
  /** True when all projects of the workspace spend the same credit. */
  shared: boolean;
}

/** The current save of a stopped or paused sandbox. */
export interface SandboxStorage extends contract.Storage {}

export interface SandboxPreview extends Omit<contract.Preview, "origin"> {
  visibility: "private" | "link" | "public";
  /** The address to open in a browser. For a private preview it asks people to sign in. */
  url?: string;
  /** The app's own address, for programs. For a private preview also send `heaven.previewHeaders()`. */
  origin?: string;
}

export interface PreviewOptions extends ChangeOptions {
  /** Default `private`. */
  visibility?: SandboxPreview["visibility"];
  /** How long the address of a `link` preview works. */
  expiresInSeconds?: number;
}

/** A command as the API answers it, or with its output as bytes once more than one answer has been put together. */
interface JobStatus extends Omit<contract.Job, "stdout" | "stderr" | "started_at" | "finished_at"> {
  state: SandboxJob["state"];
  stdout: string | Uint8Array;
  stderr: string | Uint8Array;
}

/** Every later request asks for a sandbox, a run or a job by its ID, and only takes one of this form. */
function isId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

// A command's idempotency key becomes its job ID, so it is checked like the
// IDs in a path.
function checkedKey(key: unknown): string {
  if (!isId(key)) {
    throw new HeavenError("invalid_request", `The idempotency key ${JSON.stringify(key)} is not 1 to 64 letters, digits, dashes or underscores. Nothing was sent.`);
  }
  return key;
}

/** The words as one bash command that hands each of them on unchanged. */
function quoted(argv: readonly string[]): string {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new HeavenError("invalid_request", "Pass an array with the program and its arguments. Nothing was sent.", { field: "command" });
  }
  return argv.map((word: unknown, i) => {
    if (typeof word !== "string" || word.includes("\0")) {
      throw new HeavenError("invalid_request", `Entry ${i} of the command ${typeof word === "string" ? "holds a NUL character, which no program can be given" : "is not a string"}. Nothing was sent.`, { field: "command" });
    }
    // Quote every word: bash gives some plain ones a meaning, such as A=b or time.
    return `'${word.replaceAll("'", "'\\''")}'`;
  }).join(" ");
}

/** What a finished change must have reached. */
type Goal = "running" | "stopped" | "paused" | "deleted";

const DEFAULT_WAIT_MS = 300_000;
const POLL_MS = 250;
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

/**
 * `signal` was aborted after a new sandbox had been asked for, and the
 * sandbox can still run and cost money. Either Heaven had not answered 10
 * seconds later, or nothing was deleted, because another program can use the
 * sandbox by now. Its `name` is `AbortError`, and `cause` is the signal's own
 * reason. Send the same request again with `idempotencyKey` to get the
 * sandbox.
 */
export class SandboxAborted extends HeavenError {
  override name = "AbortError";
  /** The new sandbox. Undefined if the answer had not arrived, so that only its name leads to it. */
  readonly handle?: Sandbox;

  constructor(message: string, handle: Sandbox | undefined, idempotencyKey: string, cause: unknown) {
    super("aborted", message, { sandbox: handle?.id, run: handle?.run, outcomeUnknown: handle === undefined || undefined, idempotencyKey, cause });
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
    return Math.max(0, Math.floor(Math.min(contract.MAX_WAIT_SECONDS, (this.#end - performance.now()) / 1000 - 1)));
  }

  /** What to throw for an error during the wait. */
  explain(err: unknown, handle: Sandbox | SandboxJob, message?: string): unknown {
    return this.#timeout?.aborted && !this.#caller?.aborted ? new SandboxTimeout(handle, message) : err;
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

/** How long the request lets Heaven hold its answer, in milliseconds. */
function held({ query, body }: contract.Request): number {
  const seconds = query.wait_seconds ?? (body instanceof Uint8Array ? undefined : body?.wait_seconds);
  return typeof seconds === "number" ? seconds * 1000 : 0;
}

/** The options without a hold that a caller without types slipped in. How long Heaven holds an answer is for the SDK to say. */
function unheld<T extends object>(options: T): T & { waitSeconds: undefined } {
  return { ...options, waitSeconds: undefined };
}

/** What a read is about, to name it if it fails. */
interface About {
  sandbox?: string;
  run?: string;
  job?: string;
  /** Part of a wait that has begun, so it outlasts a lost connection. */
  waiting?: boolean;
}

/** Read a command that is there, to go on after the output that was used. This never runs it again. */
async function reattached(client: Heaven, reference: SandboxJobReference, signal: AbortSignal | undefined, box?: Sandbox): Promise<SandboxJob> {
  const request = contract.resultRequest(reference?.sandbox, reference?.job);
  const after = checkedAfter(reference.after);
  const { job } = reference;
  const status = identified(await read<JobStatus>(client, request, signal, { job }), "job", { job });
  // The ID stays with the sandbox. A name can be another one's by the next read.
  return new SandboxJob(client, box ?? said(status.sandbox, "which sandbox the command is in"), status, { after });
}

async function read<T>(client: Heaven, request: contract.Request, signal: AbortSignal | undefined, about: About = {}): Promise<T> {
  const { waiting, ...names } = about;
  try {
    return await client.request<T>({ ...request, signal, waitMs: held(request), reconnectMs: waiting ? RECONNECT_MS : 0 });
  } catch (err) {
    throw err instanceof HeavenError ? new HeavenError(err.code, err.message, { ...err, ...names, cause: err }) : err;
  }
}

/**
 * The answer, if it says which sandbox or job it is about and what state that
 * is in. Without those, something that costs money could run with nobody able
 * to find it. Nothing else is checked, so an older or newer Heaven can leave
 * out or add the rest. `change` is for the answer to one.
 */
function identified<T extends SandboxStatus | JobStatus>(answer: T, kind: "sandbox" | "job", about: ErrorDetails, change?: Change): T {
  const { [kind]: id, state } = answer as unknown as Record<string, unknown>;
  if (isId(id) && typeof state === "string" && state !== "") return answer;
  const noun = kind === "job" ? "command" : kind;
  throw noAnswer(`Heaven's answer does not say ${isId(id) ? `what ${noun} ${id} is doing` : `which ${noun} it is about`}.`, change,
    isId(id) ? { ...about, [kind]: id } : about);
}

function change<T>(client: Heaven, request: contract.Request, { signal, idempotencyKey }: ChangeOptions): Promise<T> {
  return client.request<T>({ ...request, signal, idempotencyKey, waitMs: held(request) });
}

/** Send a change that answers with a sandbox. */
async function changed(client: Heaven, request: contract.Request, options: ChangeOptions, goal?: Goal): Promise<Sandbox> {
  const { signal, idempotencyKey = newIdempotencyKey() } = options;
  const status = await change<SandboxStatus>(client, request, { signal, idempotencyKey });
  return new Sandbox(client, identified(status, "sandbox", {}, { key: idempotencyKey }), goal);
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
async function accepted(client: Heaven, request: contract.Request, options: SandboxOptions & { name?: string }): Promise<Sandbox> {
  const { signal, idempotencyKey = newIdempotencyKey() } = options;
  signal?.throwIfAborted();
  const late = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const aborted = () => { timer = setTimeout(() => late.abort(signal!.reason), 10_000); };
  signal?.addEventListener("abort", aborted, { once: true });
  try {
    const box = await changed(client, request, { idempotencyKey, signal: late.signal }, "running");
    if (options.wait !== false && contract.SANDBOX_WAITING.has(box.state) && !isId(box.run)) {
      throw noAnswer(`Heaven's answer does not say which run of sandbox ${box.id} to wait for.`, { key: idempotencyKey }, { sandbox: box.id });
    }
    return box;
  } catch (err) {
    if (!late.signal.aborted || err !== late.signal.reason) throw err;
    const name = options.name === undefined ? "" : JSON.stringify(options.name) + " ";
    throw new SandboxAborted(`Heaven had not answered 10 seconds after the abort, so the new sandbox ${name}can exist, run and cost money. Send the same request again with idempotency key ${idempotencyKey} to find out. It is never made twice.`, undefined, idempotencyKey, err);
  } finally {
    signal?.removeEventListener("abort", aborted);
    clearTimeout(timer);
  }
}

/** Delete a sandbox that nobody else will delete. If that fails, the error names it and keeps what had failed before. */
async function cleanUp(box: Sandbox, options: SandboxOptions, message: string, suppressed?: unknown): Promise<void> {
  try {
    await box.delete(options);
  } catch (cause) {
    throw new HeavenError("cleanup_failed", message, { sandbox: box.id, run: box.run, suppressed, cause });
  }
}

/**
 * Wait for a new sandbox to run. If it does not, delete it. Otherwise it
 * could go on or start later, and cost money unnoticed.
 *
 * A request with a key of the caller's own can be a repeat, which Heaven
 * answers with what became of the first one. That can hold work, so it is
 * only deleted if every answer was about its first run, before that began.
 */
async function started(box: Sandbox, options: SandboxOptions): Promise<Sandbox> {
  const { signal, idempotencyKey } = options;
  let last = box;
  let unused = true;
  const seen = (item: Sandbox) => {
    last = item;
    unused &&= idempotencyKey === undefined || (item.state === "queued" || item.state === "starting") && item.id === box.id && item.run === box.run;
  };
  seen(box);
  try {
    signal?.throwIfAborted();
    return await watched(box, new Limit(options.timeoutMs ?? DEFAULT_WAIT_MS, signal), seen);
  } catch (err) {
    if (err instanceof SandboxFailed && (err.state === "deleted" || err.state === "failed")) throw err;
    if (!unused) throw abandoned(err, last, signal, idempotencyKey!);
    await cleanUp(box, { wait: false }, `Sandbox ${box.id} did not start, and deleting it failed. It can still start and cost money, so delete it by that ID.`, err);
    if (err instanceof SandboxTimeout) {
      throw new SandboxTimeout(err.handle, "The sandbox did not start in time, so it was deleted. Set a longer timeoutMs, or use wait: false to keep it in the queue.");
    }
    throw err;
  }
}

/** What to throw for several failures: a sandbox that was left behind costs money, so none of those may go unnamed. */
function worst(failures: unknown[]): unknown {
  const left = failures.filter((err): err is HeavenError => err instanceof HeavenError && err.code === "cleanup_failed");
  const [first] = left;
  if (!first || failures.length === 1) return failures[0];
  return new HeavenError("cleanup_failed", left.map(err => err.message).join(" "), {
    ...first,
    suppressed: first.suppressed ?? failures.find(err => !left.includes(err as HeavenError)),
    cause: left.length > 1 ? new AggregateError(left) : first.cause,
  });
}

/** What to throw when the wait for a new sandbox that others can use ended early. It is not deleted, so say so. */
function abandoned(err: unknown, box: Sandbox, signal: AbortSignal | undefined, idempotencyKey: string): unknown {
  // It ended by itself, and this error has it.
  if (err instanceof SandboxFailed) return err;
  const kept = `Sandbox ${box.id} was not deleted, because another program can use it by now. It can still run and cost money.`;
  if (err instanceof SandboxTimeout) return new SandboxTimeout(err.handle, `The wait ended before the sandbox was running. ${kept} Call wait() on this error's handle to go on waiting.`);
  if (signal?.aborted) return new SandboxAborted(`The wait was aborted. ${kept}`, box, idempotencyKey, signal.reason);
  return err instanceof HeavenError ? new HeavenError(err.code, `${err.message} ${kept}`, { ...err, sandbox: box.id, run: box.run, cause: err }) : err;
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
   *
   * With an `idempotencyKey` of your own, the call can be a repeat. A
   * sandbox that was seen in any state but `queued` and `starting` is then
   * never deleted, and the error says that it is still there.
   */
  async create(options: SandboxCreateOptions = {}): Promise<Sandbox> {
    const box = await this.#accepted(options);
    return options.wait === false ? box : started(box, options);
  }

  #accepted(options: SandboxCreateOptions): Promise<Sandbox> {
    return accepted(this.#client, contract.createRequest(unheld(options)), options);
  }

  /**
   * Find the project's sandbox with this name, or create it. One that is
   * already there is returned as it is: nothing starts it, changes it to
   * fit `options` or waits for it, so look at its `state`. `create` alone
   * refuses a name that is in use. The key needs `status` and `create`.
   *
   * A new sandbox is waited for like with `create`. But this never deletes
   * a sandbox, because another program can already use it under its name.
   * If the wait times out, is aborted or fails, the sandbox can still run
   * and cost money, and the error has its `handle` or the ID in `sandbox`.
   *
   * ```ts
   * let { sandbox } = await api.getOrCreate("web", { size: "small" });
   * sandbox = await sandbox.wait(); // Another program's can still be starting or stopping.
   * if (sandbox.state === "paused") sandbox = await sandbox.resume();
   * if (sandbox.state === "stopped") sandbox = await sandbox.start();
   * ```
   */
  async getOrCreate(name: string, options: Omit<SandboxCreateOptions, "name"> = {}): Promise<SandboxGetOrCreateResult> {
    const { signal, idempotencyKey = newIdempotencyKey() } = options;
    const found = await this.#named(name, signal);
    if (found) return { sandbox: found, created: false };
    signal?.throwIfAborted();
    let box: Sandbox;
    try {
      box = await this.#accepted({ ...options, name, idempotencyKey });
    } catch (err) {
      if (!(err instanceof HeavenError) || err.code !== "name_taken") throw err;
      // Someone else made it in between. If it is not a sandbox, a snapshot has the name.
      const sandbox = await this.#named(name, signal);
      if (!sandbox) throw err;
      return { sandbox, created: false };
    }
    if (options.wait === false) return { sandbox: box, created: true };
    try {
      return { sandbox: await box.wait(options), created: true };
    } catch (err) {
      throw abandoned(err, box, signal, idempotencyKey);
    }
  }

  async #named(name: string, signal: AbortSignal | undefined): Promise<Sandbox | undefined> {
    let box: Sandbox;
    try {
      box = await this.get(name, { signal });
    } catch (err) {
      if (err instanceof HeavenError && err.code === "not_found") return undefined;
      throw err;
    }
    if (said(box.name, `what sandbox ${box.id} is called`) !== name) {
      throw new HeavenError("invalid_request", `${JSON.stringify(name)} is the ID of sandbox ${JSON.stringify(box.name)}, not a name. Read it with get.`, { field: "name" });
    }
    return box;
  }

  /**
   * Create a sandbox, run the callback with it and delete it, whatever
   * happens. If it does not start, this does what `create` does. If the
   * delete fails, this throws `cleanup_failed`. The error has the sandbox's ID
   * in `sandbox`, and what the callback threw in `suppressed`.
   */
  withSandbox<T>(run: (sandbox: Sandbox) => Promise<T>): Promise<T>;
  withSandbox<T>(options: SandboxCreateOptions, run: (sandbox: Sandbox) => Promise<T>): Promise<T>;
  async withSandbox<T>(...args: [(sandbox: Sandbox) => Promise<T>] | [SandboxCreateOptions, (sandbox: Sandbox) => Promise<T>]): Promise<T> {
    const [options, run] = args.length === 1 ? [{}, args[0]] : args;
    const box = await this.create({ ...options, wait: true });
    const left = `Deleting sandbox ${box.id} failed, so it can still run and cost money. Delete it by that ID.`;
    let result: T;
    try {
      result = await run(box);
    } catch (err) {
      await cleanUp(box, {}, err instanceof Error ? `${left} Before that, this failed: ${err.message}` : left, err);
      throw err;
    }
    await cleanUp(box, {}, left);
    return result;
  }

  /**
   * Run each command in its own sandbox and return the results in the same
   * order. A command that exits with an error is a result. Any other error
   * starts no more sandboxes and is thrown once the running ones are
   * deleted. `timeoutMs` applies to each start and each command. If a sandbox
   * could not be deleted, this throws `cleanup_failed`, which names each one
   * and has any other failure in `suppressed`.
   */
  async runBatch(commands: readonly string[], options: Omit<SandboxCreateOptions, "name" | "idempotencyKey" | "wait"> & { maxConcurrency: number }): Promise<SandboxJob[]> {
    const { maxConcurrency, ...create } = options;
    const { timeoutMs, signal } = create;
    if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) throw new RangeError("maxConcurrency must be a whole number from 1 up.");
    if (!Array.isArray(commands) || commands.some(c => typeof c !== "string" || !c.trim())) {
      throw new TypeError("Pass an array of commands, none of them empty.");
    }
    // The types leave it out, but a variable or JavaScript can still bring one.
    if ((create as SandboxCreateOptions).idempotencyKey !== undefined) {
      throw new TypeError("runBatch takes no idempotencyKey. With one key, every command would get the same sandbox. Nothing was sent.");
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
    const failures = settled.flatMap(result => result.status === "rejected" ? [result.reason as unknown] : []);
    if (failures.length) throw worst(failures);
    return results;
  }

  /** Read a sandbox by its ID or name. */
  async get(sandbox: string, options: CallOptions = {}): Promise<Sandbox> {
    return new Sandbox(this.#client, identified(await read<SandboxStatus>(this.#client, contract.statusRequest(sandbox), options.signal), "sandbox", {}));
  }

  /** Read one run of a sandbox, such as one that you started before your program restarted. */
  async getRun(run: string, options: CallOptions = {}): Promise<Sandbox> {
    return new Sandbox(this.#client, identified(await read<SandboxStatus>(this.#client, contract.runRequest(run), options.signal, { run }), "sandbox", { run }));
  }

  /**
   * Go on with a command from what `reference` on its job returned, also
   * one that another program or another language's SDK saved. This never
   * runs it again. `stream` begins after the output that was already used.
   * It reads only the command, so the key needs `result` and not `status`,
   * and the job has a `sandboxId` but no `sandbox`.
   *
   * ```ts
   * const job = await api.job(JSON.parse(await readFile("job.json", "utf8")));
   * for await (const chunk of job.stream()) process.stdout.write(chunk.stdoutRaw);
   * ```
   */
  async job(reference: SandboxJobReference, options: CallOptions = {}): Promise<SandboxJob> {
    return reattached(this.#client, reference, options.signal);
  }

  /** Read the project's sandboxes, newest first, all of them. */
  async list(options: SandboxListOptions = {}): Promise<Sandbox[]> {
    const boxes: Sandbox[] = [];
    for await (const box of this.iterate(options)) boxes.push(box);
    return boxes;
  }

  /**
   * The same one by one. It asks for more only when it needs more, so you
   * can stop early.
   *
   * ```ts
   * for await (const box of api.iterate({ state: "running" })) console.log(box.name);
   * ```
   */
  async *iterate(options: SandboxListOptions = {}): AsyncGenerator<Sandbox, void, undefined> {
    const { state, labels = {}, signal } = options;
    const label = Object.entries(labels).map(([name, value]) => `${name}:${value}`).join(",");
    const fields = { state: state && [state].flat().join(","), label: label || undefined, limit: contract.MAX_PAGE };
    for await (const page of pages(cursor => read<contract.SandboxPage>(this.#client, contract.listRequest({ ...fields, cursor }), signal))) {
      for (const status of page.sandboxes) yield new Sandbox(this.#client, status as SandboxStatus);
    }
  }

  /** Read the project and what this key may do in it. */
  project(options: CallOptions = {}): Promise<SandboxProject> {
    return read(this.#client, contract.projectInfoRequest(), options.signal);
  }

  /** Read the project's credit. */
  wallet(options: CallOptions = {}): Promise<SandboxWallet> {
    return read(this.#client, contract.walletRequest(), options.signal);
  }

  /** List the project's snapshots. */
  async snapshots(options: CallOptions = {}): Promise<SandboxSnapshot[]> {
    const all: SandboxSnapshot[] = [];
    for await (const page of pages(cursor => read<{ snapshots: SandboxSnapshot[]; next_cursor?: string | null }>(this.#client, contract.snapshotsRequest({ cursor }), options.signal))) {
      for (const snapshot of page.snapshots) all.push(snapshot);
    }
    return all;
  }

  /** Delete a snapshot. Sandboxes that started from it keep their disks. Its name cannot be used again. */
  deleteSnapshot(name: string, options: ChangeOptions = {}): Promise<SandboxSnapshot> {
    return change(this.#client, contract.deleteSnapshotRequest(name), options);
  }
}

/** Wait like `wait`, and pass on each answer as it comes. */
let watched: (box: Sandbox, limit: Limit, seen: (box: Sandbox) => void) => Promise<Sandbox>;

/** A sandbox as it was when it was read. Every change returns a new one. */
export class Sandbox {
  static {
    watched = (box, limit, seen) => box.#wait(limit, undefined, seen);
  }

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
  /** The current or last run. Undefined for a new sandbox whose start has not reached a machine yet. */
  readonly run?: string;
  readonly labels: Record<string, string>;
  readonly createdAt: string;
  /**
   * When it last restarted from the inside during its current or last run,
   * for example with `reboot`. The programs it ran before then have ended,
   * and its files, its run and its charge go on. Undefined if it has not,
   * after a start or resume began a new run, and from a Heaven that does
   * not say.
   */
  readonly restartedAt?: string;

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
    this.restartedAt = status.restarted_at ?? undefined;
  }

  /** Read, write, copy, list, search, edit and move the sandbox's files. */
  get fs(): SandboxFs {
    return new SandboxFs(this.#client, this.id);
  }

  /** Find the sandbox's commands, and go on with one. */
  get jobs(): SandboxJobs {
    return new SandboxJobs(this.#client, this);
  }

  /**
   * Wait until the change that returned this sandbox is done. Throws
   * {@link SandboxFailed} if it ended in another way, and
   * {@link SandboxTimeout} after `timeoutMs`. Neither stops the work.
   */
  wait(options: CallOptions & { timeoutMs?: number } = {}): Promise<Sandbox> {
    return this.#wait(new Limit(options.timeoutMs ?? DEFAULT_WAIT_MS, options.signal));
  }

  async #wait(limit: Limit, last?: number, seen?: (box: Sandbox) => void): Promise<Sandbox> {
    const goal = this.#goal;
    let run = this.run;
    const box = await poll<Sandbox>(this, item => !contract.SANDBOX_WAITING.has(item.state), async (signal, hold) => {
      // Without a run yet, ask by the ID, never by the name. From then on follow only that run.
      const fields = { waitSeconds: hold || undefined };
      const request = run === undefined ? contract.statusRequest(this.id, fields) : contract.runRequest(run, fields);
      const about = run === undefined ? { sandbox: this.id } : { run };
      const status = await read<SandboxStatus>(this.#client, request, signal, { ...about, waiting: true });
      const item = new Sandbox(this.#client, identified(status, "sandbox", { sandbox: this.id, run }), goal);
      run ??= item.run;
      seen?.(item);
      return item;
    }, limit, last);
    // A sandbox that never started left nothing to delete.
    if (goal && box.state !== goal && !(goal === "deleted" && box.state === "failed")) {
      throw new SandboxFailed(box, `Sandbox ${box.id} is ${box.state}, not ${goal}.${box.reason ? " " + box.reason.message : ""}`);
    }
    return box;
  }

  async #change(request: contract.Request, goal: Goal, options: SandboxOptions): Promise<Sandbox> {
    const box = await changed(this.#client, request, options, goal);
    return options.wait === false ? box : box.wait(options);
  }

  /**
   * Start a stopped sandbox from its files. A paused one is refused with
   * `memory_saved` unless you set `discardMemory`, because its saved programs
   * would be lost.
   */
  start(options: SandboxStartOptions & { discardMemory?: boolean } = {}): Promise<Sandbox> {
    return this.#change(contract.startRequest(this.id, unheld(options)), "running", options);
  }

  /** Stop the sandbox and keep its files. Its programs end, and so does the charge. */
  stop(options: SandboxOptions = {}): Promise<Sandbox> {
    return this.#change(contract.stopRequest(this.id), "stopped", options);
  }

  /** Keep the sandbox's memory, programs and files, and end the charge. A nested sandbox can only stop. */
  pause(options: SandboxOptions = {}): Promise<Sandbox> {
    return this.#change(contract.pauseRequest(this.id), "paused", options);
  }

  /** Continue a paused sandbox where it left off. */
  resume(options: SandboxStartOptions = {}): Promise<Sandbox> {
    return this.#change(contract.resumeRequest(this.id, unheld(options)), "running", options);
  }

  /**
   * Change this sandbox's labels, or when it pauses or stops by itself, at any
   * time. What you leave out stays as it is. A time of 0 turns that one off.
   */
  async update(settings: SandboxUpdate, options: ChangeOptions = {}): Promise<Sandbox> {
    return changed(this.#client, contract.updateRequest(this.id, settings), options);
  }

  /**
   * Start a new sandbox from the files of this stopped one, including any
   * credentials on its disk. Like create, it leaves nothing behind when it
   * fails, except where `create` does not either. This sandbox's own labels
   * never change.
   */
  async fork(options: SandboxForkOptions = {}): Promise<Sandbox> {
    const request = contract.forkRequest(this.id, { ...unheld(options), copyLabels: options.copyLabels || undefined, sourceRun: this.run });
    const box = await accepted(this.#client, request, options);
    return options.wait === false ? box : started(box, options);
  }

  /** Cancel this start while it is queued. A sandbox with a save keeps it. */
  async cancel(options: ChangeOptions = {}): Promise<Sandbox> {
    return changed(this.#client, contract.cancelRequest(this.run!), options);
  }

  /** Delete the sandbox with its files, memory and command output. This cannot be undone. */
  async delete(options: SandboxOptions = {}): Promise<Sandbox> {
    const limit = new Limit(options.timeoutMs ?? DEFAULT_WAIT_MS, options.signal);
    const hold = options.wait === false ? 0 : limit.hold();
    const sent = performance.now();
    const box = await changed(this.#client, contract.deleteRequest(this.id, { waitSeconds: hold || undefined }), options, "deleted");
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
      const request = contract.snapshotRequest(this.id, { snapshot: name, sourceRun: source.run });
      // Each round is a request of its own, and an earlier one can have made the snapshot.
      let unknown = false;
      for (;;) {
        try {
          return await change<SandboxSnapshot>(this.#client, request, { idempotencyKey, signal });
        } catch (err) {
          if (!(err instanceof HeavenError)) throw err;
          unknown ||= err.outcomeUnknown === true;
          if (err.code !== "snapshot_uploading") throw Object.assign(err, { outcomeUnknown: unknown || undefined });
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
   * the result, whatever it is. `timeoutMs` and `signal` only end the wait.
   * The command runs until it ends, until `cancel` on the job or for as long
   * as `executionTimeoutSeconds` says. A lost connection does not stop it or
   * run it twice.
   *
   * ```ts
   * const job = await box.exec("npm test", {
   *   cwd: "/work/app", env: { CI: "1" }, onStdout: (text) => process.stdout.write(text),
   * });
   * ```
   */
  async exec(command: string, options: SandboxExecOptions = {}): Promise<SandboxJob> {
    const { cwd, env, stdin, stdinOpen = false, stdinTimeoutSeconds, executionTimeoutSeconds, onStdout, onStderr, timeoutMs = Infinity, signal, idempotencyKey = newIdempotencyKey() } = options;
    const live = onStdout !== undefined || onStderr !== undefined;
    if (live && options.wait === false) throw new TypeError("onStdout and onStderr need the wait. With wait: false, read the output with job.stream().");
    if (stdinOpen && options.wait !== false) throw new TypeError("stdinOpen needs wait: false. Then send the input with job.writeStdin() and end it with job.closeStdin().");
    if (stdinOpen && stdin !== undefined) throw new TypeError("Set either stdin, which is all of the input, or stdinOpen. With stdinOpen, send the first part with job.writeStdin().");
    if (!stdinOpen && stdinTimeoutSeconds !== undefined) throw new TypeError("stdinTimeoutSeconds needs stdinOpen.");
    // JSON turns NaN into null, and the command would run without a limit.
    if (executionTimeoutSeconds !== undefined && !(Number.isInteger(executionTimeoutSeconds) && executionTimeoutSeconds >= 1 && executionTimeoutSeconds <= 86400)) {
      throw new HeavenError("invalid_request", "executionTimeoutSeconds is not a whole number from 1 to 86400. Nothing was sent.", { field: "execution_timeout_seconds" });
    }
    checkedKey(idempotencyKey);
    const limit = new Limit(timeoutMs, signal);
    // A short wait in the first request gets most commands done in one. What
    // takes longer is read by its job ID, which no lost answer can repeat.
    const hold = options.wait === false || live ? 0 : Math.min(1, limit.hold());
    const input = typeof stdin === "string" ? { stdin } : stdin && contract.encoded(stdin);
    const request = contract.execRequest(this.id, { command, cwd, env, ...input, stdinOpen: stdinOpen || undefined, stdinTimeoutSeconds, executionTimeoutSeconds, waitSeconds: hold || undefined });
    const sent = performance.now();
    const status = await change<JobStatus>(this.#client, request, { idempotencyKey, signal }).then(
      (answer) => identified(answer, "job", {}, { key: idempotencyKey }),
    ).catch((err: unknown) => {
      // The key is the ID of the job, if there is one.
      throw err instanceof HeavenError && err.outcomeUnknown ? Object.assign(err, { job: err.job ?? idempotencyKey }) : err;
    });
    // A request that repeats an earlier key can answer a command that already has input.
    const job = new SandboxJob(this.#client, this, status, {
      input: stdinOpen && new JobInput(() => inputChannel(this.#client, this.id, status.job), options.idempotencyKey === undefined),
    });
    if (options.wait === false) return job;
    return live ? finished(await collect(this.#client, job, limit, options)) : waitJob(this.#client, job, limit, sent);
  }

  /**
   * Run a program with exactly these arguments, as `exec` does. bash gives
   * no character in them a meaning, so they can hold spaces, quotes, `$`
   * and names that you did not write. For pipes and variables use `exec`.
   *
   * ```ts
   * await box.execArgv(["git", "commit", "-m", message], { cwd: "/work/app" });
   * ```
   */
  async execArgv(argv: readonly string[], options: SandboxExecOptions = {}): Promise<SandboxJob> {
    return this.exec(quoted(argv), options);
  }

  /** Read a command by its job ID. This never runs it again. */
  async result(job: string, options: CallOptions = {}): Promise<SandboxJob> {
    return new SandboxJob(this.#client, this, identified(await read<JobStatus>(this.#client, contract.resultRequest(this.id, job), options.signal, { job }), "job", { job }));
  }

  /**
   * Read only what a command printed after `after`, which is the `next` of an
   * earlier read. One read can have less than everything, also after the
   * command has ended. `stream` on the job reads it all.
   */
  async logs(job: string, after?: string | null, options: CallOptions = {}): Promise<SandboxJob> {
    return new SandboxJob(this.#client, this, identified(await read<JobStatus>(this.#client, contract.logsRequest(this.id, job, { after: checkedAfter(after) }), options.signal, { job }), "job", { job }));
  }

  /**
   * Copy a file or a whole folder into the sandbox, of any size. `remote` is
   * its new path, and a relative one starts in `/work`. Links and
   * permissions are kept. Files of the same name are replaced and others
   * stay. Nothing changes until all of it has arrived. If this throws with
   * `outcomeUnknown`, all or part of it may be in place, so look at the path
   * before you copy it again.
   */
  async upload(local: string, remote: string, options: CallOptions = {}): Promise<SandboxCopy> {
    const { upload } = await import("./folder.ts");
    return upload(this.#client, this.id, local, remote, options.signal);
  }

  /**
   * Copy a file or a whole folder out of the sandbox, of any size. `local`
   * is its new path. Links and permissions are kept, and nothing is ever
   * written outside `local`. Files of the same name are replaced and others
   * stay. Nothing changes until all of it has arrived.
   */
  async download(remote: string, local: string, options: CallOptions = {}): Promise<SandboxCopy> {
    const { download } = await import("./folder.ts");
    return download(this.#client, this.id, remote, local, options.signal);
  }

  /** Read a file of up to 1 MiB. `fs.read` takes any size. */
  readFile(path: string, options: CallOptions = {}): Promise<Uint8Array> {
    return read(this.#client, contract.downloadRequest(this.id, { path }), options.signal);
  }

  /** Read a text file of up to 1 MiB. */
  async readText(path: string, options: CallOptions = {}): Promise<string> {
    return new TextDecoder().decode(await this.readFile(path, options));
  }

  /** Write a file of up to 1 MiB and return its size in bytes. Its folder must exist. `fs.write` takes any size. */
  async writeFile(path: string, content: string | Uint8Array, options: ChangeOptions = {}): Promise<number> {
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
    return (await change<contract.UploadResult>(this.#client, contract.uploadRequest(this.id, { path }, bytes), options)).bytes;
  }

  /**
   * Send one step of a transfer yourself. `upload` and `download` do all of
   * them for you. Pass the `run` that the start step returned to every later
   * step. A chunk has up to 512 KiB. Commit with the SHA-256 digest of the
   * whole file.
   */
  async transfer(step: Record<string, unknown>, run?: string, data?: Uint8Array, options: CallOptions = {}) {
    if (data && data.length > 512 * 1024) throw new RangeError("A chunk has up to 512 KiB.");
    const request = contract.transferRequest(this.id, { transfer: step as unknown as contract.TransferStep, run, data });
    // These steps only read, so a lost answer to one leaves nothing to find out.
    if (step.step === "status" || step.direction === "download" || step.direction === "pack") request.idempotency = "read";
    const result = await change<contract.TransferResult>(this.#client, request, options);
    return { ...result, data: result.data === undefined ? undefined : fromBase64(result.data) };
  }

  /** Read the size and time of the sandbox's save. */
  storage(options: CallOptions = {}): Promise<SandboxStorage> {
    return read(this.#client, contract.storageRequest(this.id), options.signal);
  }

  /**
   * Get a web address for a port. An app on 0.0.0.0 is always reached. One on
   * localhost only is reached only by project members signed in to a private
   * preview, where the sandbox supports it, never by a program. Only people
   * in the project can open it unless you choose `link` or `public`. A
   * program opens `origin` with `heaven.previewHeaders()`.
   */
  async preview(port: number, options: PreviewOptions = {}): Promise<SandboxPreview> {
    const { visibility = "private", expiresInSeconds } = options;
    return withOrigin(await change(this.#client, contract.previewRequest(this.id, { port, visibility, expiresInSeconds }), options));
  }

  /** List the sandbox's web previews. */
  async previews(options: CallOptions = {}): Promise<SandboxPreview[]> {
    return (await read<{ previews: SandboxPreview[] }>(this.#client, contract.previewsRequest(this.id), options.signal)).previews.map(withOrigin);
  }

  /** Close a web preview, if `revision` is still its current one. */
  async withdraw(name: string, revision: number, options: ChangeOptions = {}): Promise<boolean> {
    return (await change<contract.WithdrawResult>(this.#client, contract.withdrawRequest(this.id, { name, revision }), options)).withdrawn;
  }
}

/** The commands of a sandbox, as `box.jobs`. */
export class SandboxJobs {
  readonly #client: Heaven;
  readonly #sandbox: Sandbox;

  constructor(client: Heaven, sandbox: Sandbox) {
    this.#client = client;
    this.#sandbox = sandbox;
  }

  /**
   * Find the sandbox's commands one by one, newest first, also when it is
   * stopped or paused. It asks for more only when it needs more, so you can
   * stop early. It says which commands there were, never what they ran or
   * printed. A project key needs the `logs` permission.
   *
   * ```ts
   * for await (const { id, submittedAt, expired } of box.jobs.list()) {
   *   console.log(submittedAt, id, expired);
   * }
   * ```
   */
  async *list(options: CallOptions = {}): AsyncGenerator<SandboxJobSummary, void, undefined> {
    const { id: sandbox } = this.#sandbox;
    const ask = (cursor: string | undefined) => contract.jobsRequest(sandbox, { cursor, limit: contract.MAX_PAGE });
    for await (const { jobs } of pages(cursor => read<contract.JobPage>(this.#client, ask(cursor), options.signal, { sandbox }))) {
      for (const { job, submitted_at, expired } of said(jobs, "which commands the sandbox has")) {
        yield { id: said(isId(job) ? job : undefined, "which command is in the list"), submittedAt: submitted_at, expired };
      }
    }
  }

  /**
   * Go on with a command by its job ID, whoever started it. This never runs
   * it again. Follow its output with `stream` on the job, which begins at
   * `after`, and wait for its end with `wait`. The key needs `result`.
   *
   * ```ts
   * const job = await box.jobs.get(id, { after });
   * for await (const chunk of job.stream()) process.stdout.write(chunk.stdoutRaw);
   * const { state, exitCode } = await job.wait();
   * ```
   */
  async get(job: string, options: SandboxJobGetOptions = {}): Promise<SandboxJob> {
    return reattached(this.#client, { sandbox: this.#sandbox.id, job, after: options.after }, options.signal, this.#sandbox);
  }
}

/** What a job passes on to another read of the same command. */
interface Origin {
  sandbox: Sandbox | string;
  /** False when it was started without `stdinOpen`. */
  input: JobInput | false;
}

let originOf: (job: SandboxJob) => Origin;

/** The same command as another answer describes it. */
function again(client: Heaven, job: SandboxJob, status: JobStatus, decode: Decode = {}): SandboxJob {
  const { sandbox, input } = originOf(job);
  return new SandboxJob(client, sandbox, status, { input, after: job.after, ...decode });
}

/** A command as it was when it was read. */
export class SandboxJob {
  static {
    originOf = (job) => job.#origin;
  }

  readonly #client: Heaven;
  readonly #origin: Origin;
  /** The sandbox as it was before the command. For a job from `api.job` this throws, because only the command was read. */
  readonly sandbox!: Sandbox;
  readonly sandboxId: string;
  readonly id: string;
  /**
   * `cancelled` also when the sandbox was stopped, when no input came for
   * `stdinTimeoutSeconds`, or when the command reached its
   * `executionTimeoutSeconds`. `unknown` means that Heaven lost the result. It
   * never runs the command again.
   */
  readonly state: "running" | "finished" | "cancelled" | "unknown";
  /** Why the command ended, if the exit code does not say: `execution_timeout`, `out_of_memory`, `sandbox_stopped` or `result_lost`. */
  readonly reason?: SandboxReason;
  /** Set once the command has ended. A cancelled command can have one too, even 0, so look at `state` as well. */
  readonly exitCode?: number;
  /**
   * What the command printed, as text. Bytes that are not text are replaced.
   * In a stream, a character that is split between two chunks comes whole
   * in the second one.
   */
  readonly stdout: string;
  readonly stderr: string;
  /** The same output, byte for byte. */
  readonly stdoutRaw: Uint8Array;
  readonly stderrRaw: Uint8Array;
  /**
   * Some of the output is missing. Heaven keeps the first 2 MiB and the last
   * 6 MiB of a command. In a stream, it is missing before or in this chunk,
   * which can have no output of its own.
   */
  readonly truncated: boolean;
  /** Pass it to `logs`, `stream` or `reference` to read only what comes after this. */
  readonly next: string;
  /** Where `stream` begins if you do not say: the `after` that this job was asked for with, by `api.job` or `box.jobs.get`. */
  readonly after?: string;

  constructor(client: Heaven, sandbox: Sandbox | string, status: JobStatus, more: Decode & { input?: JobInput | false; after?: string } = {}) {
    const { text, last = false, after } = more;
    const id = typeof sandbox === "string" ? sandbox : sandbox.id;
    this.#client = client;
    this.#origin = { sandbox, input: more.input ?? new JobInput(() => inputChannel(client, id, status.job)) };
    this.after = after;
    this.sandboxId = id;
    if (typeof sandbox !== "string") {
      this.sandbox = sandbox;
    } else {
      Object.defineProperty(this, "sandbox", { enumerable: false, get() {
        throw new HeavenError("invalid_request", `Only command ${status.job} was read, not its sandbox. Read that with get(job.sandboxId), which needs the status permission.`, { sandbox, job: status.job });
      } });
    }
    this.id = status.job;
    this.state = status.state;
    this.reason = status.reason ?? undefined;
    this.exitCode = status.exit_code ?? undefined;
    this.stdoutRaw = bytes(status, "stdout");
    this.stderrRaw = bytes(status, "stderr");
    this.stdout = text ? text.stdout.decode(this.stdoutRaw, { stream: !last }) : new TextDecoder().decode(this.stdoutRaw);
    this.stderr = text ? text.stderr.decode(this.stderrRaw, { stream: !last }) : new TextDecoder().decode(this.stderrRaw);
    this.truncated = status.truncated;
    this.next = status.next;
  }

  /**
   * Wait until the command ends. There is no time limit unless you set
   * `timeoutMs`. Ending the wait leaves the command running. Throws
   * {@link SandboxFailed} when the command has no exit code. A cancelled one
   * can have one, even 0, so look at `state` as well.
   */
  wait(options: CallOptions & { timeoutMs?: number } = {}): Promise<SandboxJob> {
    return waitJob(this.#client, this, new Limit(options.timeoutMs ?? Infinity, options.signal));
  }

  /**
   * Follow the output as the command writes it, until it ends. Each item
   * holds only what is new. After a lost connection it goes on where it was.
   * Pass the `next` of an earlier read to go on from there, or `""` for the
   * start. Leaving the loop or aborting `signal` ends only the reading, not
   * the command.
   *
   * Nothing is left out silently. Where output is missing, a chunk has
   * `truncated`, even if it has no output. If Heaven answers with output
   * that you already had, this throws `no_answer` instead of repeating it.
   *
   * ```ts
   * const job = await box.exec("npm test", { wait: false });
   * for await (const { stdout, stderr } of job.stream()) process.stdout.write(stdout + stderr);
   * const { state, exitCode } = await job.wait();
   * ```
   */
  async *stream(after: string | null | undefined = this.after, options: CallOptions = {}): AsyncGenerator<SandboxJob> {
    // Where a loss was last reported. An older guest repeats it in every answer.
    let lost: string | undefined;
    for await (const chunk of chunks(this.#client, this, after, new Limit(Infinity, options.signal))) {
      const news = chunk.truncated && chunk.next !== lost;
      if (chunk.truncated) lost = chunk.next;
      if (news || chunk.stdoutRaw.length || chunk.stderrRaw.length || chunk.stdout || chunk.stderr) yield chunk;
    }
  }

  /**
   * Send text or bytes of any size to a command that was started with
   * `stdinOpen`, and wait until it has taken them. A command that reads
   * slowly makes this wait. Writes at the same time go one after the other.
   *
   * It returns only once all of the data is known to have arrived. If the
   * command ends or closes its input before that, this throws `stdin_closed`.
   * A lost answer is asked for again, and nothing arrives twice.
   *
   * If this throws, also after an abort, the command can have part of the
   * data. Other writes and `closeStdin` then throw `stdin_conflict` until you
   * settle it with an `offset`: the one where that data began, to write the same
   * data again, or the one that `stdinStatus` says, to go on from there.
   *
   * A handle from `result`, `api.job` or an `exec` with your own
   * `idempotencyKey` can meet a command that already has input. Its first
   * write then throws `stdin_offset` unless it has an `offset`: 0 to send the same input
   * again from its start, or how much the command has to go on after it.
   *
   * ```ts
   * const job = await box.execArgv(["sort", "-n"], { stdinOpen: true, wait: false });
   * for (const n of [3, 1, 2]) await job.writeStdin(`${n}\n`);
   * await job.closeStdin();
   * const { stdout } = await job.wait();
   * ```
   */
  async writeStdin(data: string | Uint8Array, options: SandboxInputOptions = {}): Promise<SandboxInput> {
    return this.#stdin().write(data, options.offset, options.signal);
  }

  /**
   * Read how much input the command has and whether it takes more. It gives
   * the command nothing, settles no write that failed, and keeps
   * `stdinTimeoutSeconds` from running out. It waits for writes under way.
   */
  async stdinStatus(options: CallOptions = {}): Promise<SandboxInput> {
    return this.#stdin().status(options.signal);
  }

  /**
   * End the command's standard input, once everything written before has
   * arrived, and wait until Heaven says that it is closed. Doing it again
   * does nothing. It is refused where a write without an `offset` would be,
   * because the command would take part of its input for all of it. `offset`
   * then says how long the whole input is, and must be what the command has.
   *
   * It throws {@link SandboxTimeout} after `timeoutMs`, 5 minutes without
   * one, counted from when the writes before it are done.
   */
  async closeStdin(options: SandboxInputOptions & { timeoutMs?: number } = {}): Promise<SandboxInput> {
    const { offset, signal, timeoutMs = DEFAULT_WAIT_MS } = options;
    const input = this.#stdin();
    let limit: Limit | undefined;
    try {
      return await input.close(offset, signal, () => (limit = new Limit(timeoutMs, signal)).signal);
    } catch (err) {
      throw (limit as Limit | undefined)?.explain(err, this, "The command's input did not close in time, so it can still be open. Call closeStdin again.") ?? err;
    }
  }

  #stdin(): JobInput {
    const { input } = this.#origin;
    if (input === false) {
      throw new HeavenError("invalid_request", `Command ${this.id} was started without stdinOpen, so it takes no more input. Start it with stdinOpen: true and wait: false. Nothing was sent.`, { job: this.id, field: "stdin_open" });
    }
    return input;
  }

  /**
   * What another program needs to go on with this command: save it as JSON
   * and pass it to `api.job`. `after` is the `next` of the last output that
   * you have used. Nothing guesses it, so no output is skipped. `next` counts
   * bytes, so use `stdoutRaw` and `stderrRaw` with it: the text of a chunk
   * leaves out a character that is still incomplete.
   *
   * ```ts
   * for await (const chunk of job.stream()) {
   *   process.stdout.write(chunk.stdoutRaw);
   *   await writeFile("job.json", JSON.stringify(job.reference(chunk.next)));
   * }
   * ```
   */
  reference(after: string | null | undefined = this.after): SandboxJobReference {
    const next = checkedAfter(after);
    return { sandbox: this.sandboxId, job: this.id, ...(next && { after: next }) };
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
    const request = contract.cancelJobRequest(this.sandboxId, this.id, { force, waitSeconds: hold || undefined });
    const idempotencyKey = newIdempotencyKey();
    const status = await change<JobStatus>(this.#client, request, { signal, idempotencyKey });
    const job = again(this.#client, this, identified(status, "job", { job: this.id }, { key: idempotencyKey, asIs: true }));
    return wait === false ? job : pollJob(this.#client, job, limit, sent);
  }
}

/** Text can be split between two reads in the middle of a character. */
interface Decoders {
  stdout: TextDecoder;
  stderr: TextDecoder;
}

interface Decode {
  text?: Decoders;
  /** Nothing comes after it, so an incomplete character stays incomplete. */
  last?: boolean;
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

function pollJob(client: Heaven, current: SandboxJob, limit: Limit, last?: number): Promise<SandboxJob> {
  const { id: job, sandboxId } = current;
  return poll<SandboxJob>(current, item => !contract.JOB_WAITING.has(item.state), async (signal, hold) => {
    const request = contract.resultRequest(sandboxId, job, { waitSeconds: hold || undefined });
    return again(client, current, identified(await read<JobStatus>(client, request, signal, { job, waiting: true }), "job", { job }));
  }, limit, last);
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
  const stdout: Uint8Array[] = [], stderr: Uint8Array[] = [];
  let truncated = false;
  let last!: JobStatus;
  for await (const chunk of chunks(client, job, undefined, limit, (status) => { last = status; })) {
    stdout.push(chunk.stdoutRaw);
    stderr.push(chunk.stderrRaw);
    truncated ||= chunk.truncated;
    if (chunk.stdout) await on.onStdout?.(chunk.stdout);
    if (chunk.stderr) await on.onStderr?.(chunk.stderr);
  }
  return again(client, job, { ...last, stdout: join(stdout), stderr: join(stderr), truncated });
}

/** Every answer about a command's output as a job, with its text in whole characters. */
async function* chunks(
  client: Heaven, job: SandboxJob, after: string | null | undefined, limit: Limit, seen?: (status: JobStatus) => void,
): AsyncGenerator<SandboxJob> {
  const text = decoders();
  let last!: JobStatus;
  for await (const status of follow(client, job, checkedAfter(after), limit)) {
    seen?.(status);
    yield again(client, job, last = status, { text });
  }
  // The output can end in the middle of a character.
  const rest = again(client, job, { ...last, stdout: "", stderr: "", truncated: false }, { text, last: true });
  if (rest.stdout || rest.stderr) yield rest;
}

/** Where to read from, as a caller says it. Only undefined, null and "" are the start, so a mistake like 0 does not read everything again. */
function checkedAfter(after: unknown): string | undefined {
  if (after === undefined || after === null || after === "") return undefined;
  if (typeof after === "string") return after;
  throw new HeavenError("invalid_request", "after is not the next of an earlier read. Nothing was sent.", { field: "after" });
}

/** A cursor as how many bytes of output are before it. Undefined for a form that this version does not know. */
function position(cursor: string | undefined): bigint | undefined {
  return cursor === undefined ? 0n : /^[0-9]{1,19}$/.test(cursor) ? BigInt(cursor) : undefined;
}

/**
 * Every answer about a command's output after `after`, until it has ended
 * and nothing is left. A lost answer is asked for again from the same place.
 * The cursor only goes forward, and what is missing is marked `truncated`.
 */
async function* follow(client: Heaven, job: SandboxJob, after: string | undefined, limit: Limit): AsyncGenerator<JobStatus> {
  // What is left to read is only known for a read from the start.
  let seen = after === undefined ? 0 : NaN;
  for (;;) {
    if (limit.over) throw new SandboxTimeout(job);
    const began = performance.now();
    let status: JobStatus;
    try {
      const request = contract.logsRequest(job.sandboxId, job.id, { after, waitSeconds: limit.hold() || undefined });
      status = identified(await read<JobStatus>(client, request, limit.signal, { job: job.id, waiting: true }), "job", { job: job.id });
    } catch (err) {
      throw limit.explain(err, job);
    }
    const size = bytes(status, "stdout").length + bytes(status, "stderr").length;
    const ended = !contract.JOB_WAITING.has(status.state);
    const from = position(after), to = position(status.next);
    const known = from !== undefined && to !== undefined;
    if (known && to < from || size > 0 && status.next === after) {
      if (size > 0) {
        throw new HeavenError("no_answer", `Heaven answered with output of command ${job.id} from before ${after}, which was already read. Read again from the next of the last output that you used.`, { job: job.id });
      }
      // A node can answer with less than was read before. Once the command has ended, that is all there will be.
      status = { ...status, next: after!, truncated: status.truncated || ended };
    } else if (known && to - from > size) {
      status = { ...status, truncated: true };
    }
    yield status;
    seen += size;
    const total = status.stdout_bytes + status.stderr_bytes;
    if (ended && (seen === total || Number(to) === total || size === 0 && status.next === after)) return;
    after = status.next;
    // Output often comes in many small pieces. An answer without any was not held.
    const pause = (ended || size > 64 * 1024 ? 0 : size ? OUTPUT_MS : POLL_MS) - (performance.now() - began);
    if (pause > 0) await sleep(pause, limit.signal).catch((err: unknown) => { throw limit.explain(err, job); });
  }
}
