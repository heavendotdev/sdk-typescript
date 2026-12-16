import { HeavenError, type ErrorKind, type ServerError } from "./errors.ts";
import { projectLogin } from "./login.ts";
import { Sandboxes } from "./sandboxes.ts";
import { Files } from "./files.ts";
import { ExecStream, STREAM_TIMEOUT_MS } from "./stream.ts";
import type {
  CommandEntry,
  ComputerList,
  ComputerListEntry,
  ComputerState,
  CreateResult,
  ExecResult,
  InspectResult,
  Operation,
  OperationGroup,
  OperationResult,
  OperationView,
  RemovalResults,
} from "./types.ts";

// Project sandboxes and the legacy Computer command API share this HTTP client.

export const VERSION = "0.8.0";

/** A command's fields: strings, numbers, switches, lists and objects, as docs/COMMAND_REFERENCE.md names them. */
export type Fields = Record<string, unknown>;

export interface HeavenOptions {
  /** A project key, API key or signed token (`heaven0…`). Defaults to `HEAVEN_API_KEY`. In Node.js, a sandbox client without a key or base URL uses the project saved by `hvn auth login`. */
  apiKey?: string;
  /**
   * Heaven's address. Defaults to `https://` + `HEAVEN_DOMAIN`, else
   * `https://heaven.dev`. HTTPS, or HTTP to a loopback address (a local
   * stand-in): the key is never sent in the clear over a network.
   */
  baseUrl?: string;
  /** How long one request may take, in milliseconds, before any wait it asks for. Defaults to 90,000 for sandbox files and 60,000 for other requests. */
  timeoutMs?: number;
  /**
   * How many times a request whose connection failed before any answer is
   * sent again, a second apart: a read, or a change sent with a request ID,
   * which Heaven answers as it answered the first, never acting twice.
   * Never a timeout, and never a change without a request ID. Default 1.
   */
  retries?: number;
  /** The `fetch` to send with. Defaults to the global one. */
  fetch?: typeof fetch;
  /** Sent as `User-Agent` where the runtime allows it. */
  userAgent?: string;
}

/** Per-call options. */
export interface CallOptions {
  /** Abandons the request. An accepted change carries on in Heaven. */
  signal?: AbortSignal;
}

/** Options of a change that takes a request ID. */
export interface ChangeOptions extends CallOptions {
  /**
   * The change's request ID, sent as `Idempotency-Key` (1 to 128 bytes).
   * Sending the same change again with it answers the first answer and
   * never does it twice. Made here when left out, and answered as
   * `request_id`, or as the error's `requestId` when the answer was lost.
   */
  requestId?: string;
}

/** A /v1 answer: the command's `data` and what its headers say. */
export interface Answer<T = unknown> {
  data: T;
  /** The HTTP status: 200. */
  status: number;
  /** `Heaven-Request-Id`: the request ID, to quote to support. */
  requestId: string | undefined;
  /** `Heaven-Exit-Status`: what the command exits with over SSH. 1 for a change some of whose targets failed. */
  exitStatus: number | undefined;
}

/** A raw request to a /v1 endpoint. */
export interface RequestSpec extends CallOptions {
  method: "GET" | "POST" | "DELETE";
  /** Such as `/v1/computer/`. */
  path: string;
  /** Query fields; a list repeats its field. */
  query?: Fields;
  /** A JSON body, or raw bytes sent as `application/octet-stream`. */
  body?: Fields | Uint8Array;
  /** Sent as `Idempotency-Key`, for a command that takes a request ID. */
  requestId?: string;
  /** How long Heaven may hold the answer for a wait the request asks for, in milliseconds. */
  waitMs?: number;
}

/** `view`'s filters. */
export interface ListFilter {
  pool?: string;
  tag?: string;
  /** A case-insensitive glob over names. */
  pattern?: string;
  /** Any of these states. */
  states?: ComputerState[];
  /** Only Computers shared with you. */
  shared?: boolean;
  organization?: string;
  /** A page of at most this many, by name. */
  limit?: number;
  /** The `next` of the previous page. */
  after?: string;
}

/** `create`'s fields (docs/COMMAND_REFERENCE.md, `create`). */
export interface CreateFields {
  name?: string;
  /** Several Computers alike, one per name. */
  names?: string[];
  /** Several Computers alike with generated names. */
  count?: number | string;
  pool?: string;
  organization?: string;
  image?: string;
  template?: string;
  setup_script?: string;
  env?: string[];
  tags?: string[];
  comment?: string;
  cpu?: number | string;
  memory?: string;
  disk?: string;
  domain?: string;
  /** Start from an existing Computer's disk, or one of its snapshots. */
  copy?: { computer: string; snapshot?: string };
  /** Preview what would be made, and whether it fits. */
  dry_run?: boolean;
  /** Answer once the create finishes: `true` for up to 10 minutes, or a duration such as `2m`. */
  wait?: boolean | string;
  [field: string]: unknown;
}

/** Options of a Computer power change. */
export interface PowerOptions extends ChangeOptions {
  /** Answer once it finishes: `true` for up to 10 minutes, or a duration such as `2m`. */
  wait?: boolean | string;
}

/** Options of {@link Operations.wait}. */
export interface WaitOptions extends CallOptions {
  /** How long to wait in all, in milliseconds. Default 10 minutes. */
  timeoutMs?: number;
}

/** Options of {@link Heaven.exec}. */
export interface ExecOptions extends CallOptions {
  /** The command's standard input. Up to 1 MiB goes in the JSON body; more is streamed as the request body. */
  stdin?: string | Uint8Array;
}

/** Options of {@link Heaven.execStream}. */
export interface ExecStreamOptions extends ExecOptions {
  /** How long the whole stream may take, in milliseconds, apart from `timeoutMs` for other requests. Default 61 minutes: the lobby stops a streamed command after an hour. */
  timeoutMs?: number;
}

const MAX_WAIT_MS = 10 * 60_000;
const STDIN_IN_JSON = 1 << 20;
const RESEND_AFTER_MS = 1000;

export class Heaven {
  readonly baseUrl: string;
  /** Create a Linux sandbox or reconnect to one. */
  readonly sandboxes: Sandboxes;
  /** Computers in legacy pools. */
  readonly computers: Computers;
  readonly operations: Operations;
  /** Files in a Computer: upload and download. */
  readonly files: Files;
  readonly #apiKey: string | undefined;
  readonly #readLogin?: () => ReturnType<typeof projectLogin>;
  #login?: ReturnType<typeof projectLogin>;
  readonly #timeoutMs: number;
  readonly #sandboxFileTimeoutMs: number;
  readonly #retries: number;
  readonly #fetch: typeof fetch;
  readonly #userAgent: string;
  readonly #origin: string;
  readonly #catalog = new Map<string, Promise<CommandEntry>>();

  constructor(options: HeavenOptions = {}) {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined>; platform?: string } }).process;
    const env = proc?.env ?? {};
    this.#apiKey = options.apiKey ?? env.HEAVEN_API_KEY;
    if (this.#apiKey === undefined && options.baseUrl === undefined && proc?.platform) {
      const { HOME, XDG_CONFIG_HOME, LOCALAPPDATA, HEAVEN_DOMAIN, HEAVEN_PROJECT_ID } = env;
      const platform = proc.platform;
      this.#readLogin = () => projectLogin({ HOME, XDG_CONFIG_HOME, LOCALAPPDATA, HEAVEN_DOMAIN, HEAVEN_PROJECT_ID }, platform);
    }
    this.baseUrl = (options.baseUrl ?? `https://${env.HEAVEN_DOMAIN || "heaven.dev"}`).replace(/\/+$/, "");
    this.#origin = checkedOrigin(this.baseUrl);
    this.#timeoutMs = options.timeoutMs ?? 60_000;
    this.#sandboxFileTimeoutMs = options.timeoutMs ?? 90_000;
    this.#retries = options.retries ?? 1;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#userAgent = options.userAgent ?? `heaven-typescript/${VERSION}`;
    this.sandboxes = new Sandboxes(this);
    this.computers = new Computers(this);
    this.operations = new Operations(this);
    this.files = new Files(this, this.#retries, this.#timeoutMs);
  }

  /**
   * Sends one request to a /v1 endpoint and answers its `data`, or throws
   * a {@link HeavenError}. The other methods are built on it.
   */
  async request<T = unknown>(spec: RequestSpec): Promise<Answer<T>> {
    let url = this.#url(spec.path, spec.query);
    const headers = this.#headers();
    if (this.#readLogin && bareJson(spec.path)) {
      if (url.pathname !== spec.path || spec.path.includes("%")) throw new HeavenError("invalid", "Invalid project path.");
      const login = await (this.#login ??= this.#readLogin());
      if (url.searchParams.getAll("project").some(id => id !== login.project)) {
        throw new HeavenError("invalid", "Choose the project with hvn project use.");
      }
      url = new URL("https://" + login.host + url.pathname + url.search);
      url.searchParams.set("project", login.project);
      headers.Authorization = "Bearer " + login.token;
    }
    if (spec.requestId !== undefined) headers["Idempotency-Key"] = spec.requestId;
    let body: string | Uint8Array | undefined;
    if (spec.body instanceof Uint8Array) {
      body = spec.body;
      headers["Content-Type"] = "application/octet-stream";
    } else if (spec.body !== undefined) {
      body = JSON.stringify(spec.body);
      headers["Content-Type"] = "application/json";
    }
    // A read changed nothing, and a change with a request ID is answered
    // as the first was: both may be sent again when no answer came.
    const resendable = spec.method === "GET" || spec.requestId !== undefined;
    for (let attempt = 0; ; attempt++) {
      const timeoutMs = SANDBOX_FILES.test(spec.path) ? this.#sandboxFileTimeoutMs : this.#timeoutMs;
      const timeout = AbortSignal.timeout(timeoutMs + Math.min(spec.waitMs ?? 0, MAX_WAIT_MS));
      const signal = spec.signal ? AbortSignal.any([spec.signal, timeout]) : timeout;
      let response: Response;
      try {
        response = await this.#fetch(url, { method: spec.method, headers, body: body as BodyInit | undefined, signal, redirect: "error" });
      } catch (cause) {
        if (spec.signal?.aborted) throw spec.signal.reason;
        if (!timeout.aborted && resendable && attempt < this.#retries) {
          await sleep(RESEND_AFTER_MS, spec.signal);
          continue;
        }
        throw lost(spec, timeout.aborted, cause);
      }
      try {
        return await answer<T>(response, spec);
      } catch (cause) {
        if (cause instanceof HeavenError) throw cause;
        if (spec.signal?.aborted) throw spec.signal.reason;
        throw lost(spec, timeout.aborted, cause);
      }
    }
  }

  /**
   * @internal A request whose body or answer streams ({@link Files}): it
   * answers a 200 response with its body unread, throws Heaven's refusal
   * as a {@link HeavenError}, and lets a failed connection's error through
   * for the caller to judge. It is sent once.
   */
  async transfer(spec: { method: "GET" | "POST"; path: string; query: Fields; body?: ReadableStream<Uint8Array>; signal: AbortSignal }): Promise<Response> {
    const url = this.#url(spec.path, spec.query);
    const headers = this.#headers();
    if (spec.body) headers["Content-Type"] = "application/octet-stream";
    const init = { method: spec.method, headers, body: spec.body, signal: spec.signal, redirect: "error", ...(spec.body && { duplex: "half" }) };
    const response = await this.#fetch(url, init as RequestInit);
    if (response.status !== 200) await answer(response, { method: spec.method, path: spec.path });
    return response;
  }

  // Only a path on the configured origin: an absolute or protocol-relative
  // one (`//host`, `/\\host`) would carry the key to another host.
  #url(path: string, query: Fields | undefined): URL {
    const url = /^\/(?![\/\\])/.test(path) ? new URL(path, this.baseUrl + "/") : undefined;
    if (!url || url.origin !== this.#origin) {
      throw new HeavenError("invalid", `${JSON.stringify(path)} is not a path on ${this.#origin}; nothing was sent.`);
    }
    for (const [name, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null) continue;
      for (const v of Array.isArray(value) ? value : [value]) url.searchParams.append(name, String(v));
    }
    return url;
  }

  #headers(): Record<string, string> {
    const headers: Record<string, string> = { Accept: "application/json", "User-Agent": this.#userAgent };
    if (this.#apiKey) headers.Authorization = `Bearer ${this.#apiKey}`;
    return headers;
  }

  /**
   * Runs any command by its catalog name, such as `pool view` or
   * `snapshot create`, with its fields as docs/COMMAND_REFERENCE.md names
   * them. The route comes from the catalog (`command view`), read once per
   * command. A command that takes a request ID gets one, `requestId` or
   * one made here; a `requestId` given for a command that takes none is
   * refused here, before anything is sent.
   */
  async command<T = unknown>(name: string, fields: Fields = {}, options: ChangeOptions = {}): Promise<Answer<T>> {
    const entry = await this.describe(name, options);
    const route = entry.route;
    if (!route) throw new HeavenError("invalid", `${entry.name} is not served over HTTPS; run it over SSH.`);
    if (!route.path.startsWith("/v1/")) throw new HeavenError("invalid", `The catalog routes ${entry.name} to ${JSON.stringify(route.path)}, not a /v1 path; nothing was sent.`);
    // Whether it takes a request ID is the lobby's rule: its --request-id
    // flag. That is not always its retry class (`pool delete` and
    // `transfer` take one and are `reconcile`).
    const takesRequestId = entry.flags ? entry.flags.some((f) => f.name === "request-id") : entry.retry === "request-id";
    if (options.requestId !== undefined && !takesRequestId) {
      throw new HeavenError("invalid", `${entry.name} takes no request ID; nothing was sent. See docs/API.md, "Retries", for how to repeat it safely.`);
    }
    const requestId = options.requestId ?? (takesRequestId ? newRequestId() : undefined);
    const waitMs = waitBudget(fields);
    if (route.method === "GET") {
      const query = route.view ? { ...fields, view: route.view } : fields;
      return this.request<T>({ method: "GET", path: route.path, query, requestId, waitMs, signal: options.signal });
    }
    const body = route.action ? { ...fields, action: route.action } : fields;
    return this.request<T>({ method: "POST", path: route.path, body, requestId, waitMs, signal: options.signal });
  }

  /** A command's catalog entry: its route, fields and how it is retried. Read once per command and kept. */
  describe(name: string, options: CallOptions = {}): Promise<CommandEntry> {
    let entry = this.#catalog.get(name);
    if (!entry) {
      entry = this.request<{ commands: CommandEntry[] | null }>({ method: "GET", path: "/v1/command/", query: { command: name }, signal: options.signal }).then((a) => {
        const found = a.data.commands?.find((c) => c.name === name) ?? a.data.commands?.[0];
        if (!found) throw new HeavenError("not_found", `No command ${name}.`);
        return found;
      });
      this.#catalog.set(name, entry);
      entry.catch(() => this.#catalog.delete(name));
    }
    return entry;
  }

  /**
   * Runs one shell command inside a Computer and answers its output and
   * exit status, within 30 seconds and 1 MiB of output. It is never sent
   * again by itself: an answer lost on the way is `unknown`, and only
   * the Computer can say whether it ran. A command meant to outlast the
   * request starts itself in the background (`nohup CMD >LOG 2>&1 &`).
   */
  async exec(computer: string, command: string, options: ExecOptions = {}): Promise<ExecResult> {
    const { data } = await this.request<{ output?: string; exit_code: number }>(execSpec(computer, command, options));
    const output = fromBase64(data.output ?? "");
    return { output, exitCode: data.exit_code, text: () => new TextDecoder().decode(output) };
  }

  /**
   * Runs one shell command inside a Computer and answers its output as it
   * is written, standard output and standard error apart, for up to the
   * lobby's hour:
   *
   * ```ts
   * const run = await heaven.execStream("blog", "make test");
   * for await (const { stream, data } of run) process[stream].write(data);
   * console.log("exit", run.exitCode);
   * ```
   *
   * A refusal before the command starts throws its {@link HeavenError}
   * here. Once the stream has begun, one that ends without an exit status
   * fails the loop with an {@link ExecStreamError}. It is sent once and
   * never again. Leaving the loop early, `cancel()` or `signal` ends the
   * request, which stops the command.
   */
  async execStream(computer: string, command: string, options: ExecStreamOptions = {}): Promise<ExecStream> {
    const spec = execSpec(computer, command, options);
    const url = this.#url(spec.path, spec.query);
    const headers: Record<string, string> = { ...this.#headers(), Accept: "application/x-ndjson" };
    const raw = spec.body instanceof Uint8Array;
    headers["Content-Type"] = raw ? "application/octet-stream" : "application/json";
    const body = raw ? (spec.body as Uint8Array) : JSON.stringify(spec.body);
    const timeoutMs = options.timeoutMs ?? STREAM_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(timeoutMs);
    const stop = new AbortController();
    const signal = AbortSignal.any(options.signal ? [stop.signal, timeout, options.signal] : [stop.signal, timeout]);
    let response: Response;
    try {
      response = await this.#fetch(url, { method: "POST", headers, body: body as BodyInit, signal, redirect: "error" });
    } catch (cause) {
      if (options.signal?.aborted) throw options.signal.reason;
      throw lost(spec, timeout.aborted, cause);
    }
    const type = (response.headers.get("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (response.status === 200 && type === "application/x-ndjson") return new ExecStream(response, stop, timeout, timeoutMs, options.signal);
    try {
      await answer(response, spec);
    } catch (cause) {
      if (cause instanceof HeavenError) throw cause;
      if (options.signal?.aborted) throw options.signal.reason;
      throw lost(spec, timeout.aborted, cause);
    }
    throw new HeavenError("unknown", `Heaven answered without a stream (HTTP ${response.status}). The command may have run: check inside the Computer before running it again.`, {
      status: response.status,
      requestId: response.headers.get("Heaven-Request-Id") ?? undefined,
    });
  }
}

/** Computers: list, read, create, delete, start, stop and restart. */
export class Computers {
  readonly #heaven: Heaven;
  constructor(heaven: Heaven) {
    this.#heaven = heaven;
  }

  /** Computers you can reach, narrowed by `filter`; with `limit`, one page of them. */
  async list(filter: ListFilter = {}, options: CallOptions = {}): Promise<ComputerList> {
    const { states, ...rest } = filter;
    const query: Fields = { ...rest, states };
    return (await this.#heaven.request<ComputerList>({ method: "GET", path: "/v1/computer/", query, signal: options.signal })).data;
  }

  /** Every Computer that matches `filter`, read a page at a time. */
  async *each(filter: Omit<ListFilter, "after"> = {}, options: CallOptions = {}): AsyncGenerator<ComputerListEntry> {
    let after: string | undefined;
    do {
      const page = await this.list({ limit: 500, ...filter, after }, options);
      yield* page.computers ?? [];
      after = page.next;
    } while (after);
  }

  /** One Computer by name or ID: its state, recent operations and the parts you may read. */
  async view(computer: string, options: CallOptions & { organization?: string } = {}): Promise<InspectResult> {
    const query = { computer, organization: options.organization };
    return (await this.#heaven.request<InspectResult>({ method: "GET", path: "/v1/computer/", query, signal: options.signal })).data;
  }

  /**
   * Creates a Computer, or several with `names` or `count`. Answers once
   * the create is accepted (or finished, with `wait`); follow its
   * operation with `heaven.operations.wait`.
   */
  async create(fields: CreateFields = {}, options: ChangeOptions = {}): Promise<CreateResult> {
    // The API takes these numbers as strings, as they are typed.
    const body: Fields = { ...fields };
    for (const name of ["count", "cpu"]) if (typeof body[name] === "number") body[name] = String(body[name]);
    return (await this.#change<CreateResult>("/v1/computer/create", body, options)).data;
  }

  /** Deletes Computers with their disks and snapshots, without asking. */
  async delete(computers: string | string[], options: ChangeOptions = {}): Promise<RemovalResults> {
    const body = { computers: Array.isArray(computers) ? computers : [computers] };
    return (await this.#change<RemovalResults>("/v1/computer/delete", body, options)).data;
  }

  /** Boots a stopped Computer. */
  start(computer: string, options: PowerOptions = {}): Promise<OperationResult> {
    return this.#power("start", computer, options);
  }

  /** Shuts a Computer down, keeping its disk. */
  stop(computer: string, options: PowerOptions = {}): Promise<OperationResult> {
    return this.#power("stop", computer, options);
  }

  /** Restarts a Computer. */
  restart(computer: string, options: PowerOptions = {}): Promise<OperationResult> {
    return this.#power("restart", computer, options);
  }

  async #power(action: string, computer: string, options: PowerOptions): Promise<OperationResult> {
    const body: Fields = { computer, action, wait: options.wait };
    return (await this.#change<OperationResult>("/v1/computer/modify", body, options)).data;
  }

  #change<T>(path: string, fields: Fields, options: ChangeOptions): Promise<Answer<T>> {
    const body = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
    return this.#heaven.request<T>({
      method: "POST",
      path,
      body,
      requestId: options.requestId ?? newRequestId(),
      waitMs: waitBudget(body),
      signal: options.signal,
    });
  }
}

/** Operations: what an accepted change is doing. */
export class Operations {
  readonly #heaven: Heaven;
  constructor(heaven: Heaven) {
    this.#heaven = heaven;
  }

  /** An operation or operation group as it is now, also after its Computer is gone. */
  async view(operation: string, options: CallOptions = {}): Promise<Operation | OperationGroup> {
    const query = { operation };
    return (await this.#heaven.request<OperationView>({ method: "GET", path: "/v1/operation/", query, signal: options.signal })).data.operation;
  }

  /**
   * Waits for an operation to finish, with Heaven holding each read until
   * it does (at most 10 minutes a read), and answers it. Past `timeoutMs`
   * it answers the operation as it then is, still `accepted`: not finished
   * yet, never failed. Check `state`.
   */
  async wait(operation: string, options: WaitOptions = {}): Promise<Operation | OperationGroup> {
    const deadline = Date.now() + (options.timeoutMs ?? MAX_WAIT_MS);
    for (;;) {
      const remaining = deadline - Date.now();
      const left = Math.min(remaining, MAX_WAIT_MS);
      const query = left >= 1000 ? { operation, wait: true, timeout: `${Math.floor(left / 1000)}s` } : { operation };
      let op: Operation | OperationGroup;
      try {
        const answer = await this.#heaven.request<OperationView>({ method: "GET", path: "/v1/operation/", query, waitMs: Math.max(left, 0), signal: options.signal });
        op = answer.data.operation;
      } catch (err) {
        // An expired server wait returns unknown. Groups can omit operation_id.
        if (!("wait" in query) || !(err instanceof HeavenError) || err.status !== 503 || err.error?.kind !== "unknown" || (err.operationId && err.operationId !== operation)) throw err;
        op = await this.view(operation, options);
        if (remaining <= MAX_WAIT_MS) return op;
      }
      if (op.state !== "accepted" || Date.now() >= deadline - 1000) return op;
    }
  }
}

// exec's request: up to 1 MiB of input in the JSON body, more as the
// request body with the fields in the query.
function execSpec(computer: string, command: string, options: ExecOptions): RequestSpec {
  const stdin = typeof options.stdin === "string" ? new TextEncoder().encode(options.stdin) : options.stdin;
  return stdin && stdin.length > STDIN_IN_JSON
    ? { method: "POST", path: "/v1/computer/exec", query: { computer, command }, body: stdin, signal: options.signal }
    : { method: "POST", path: "/v1/computer/exec", body: stdin ? { computer, command, stdin: toBase64(stdin) } : { computer, command }, signal: options.signal };
}

// The origin of a base URL the key may be sent to: HTTPS, or HTTP to a
// loopback address.
function checkedOrigin(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new HeavenError("invalid", `baseUrl ${JSON.stringify(baseUrl)} is not a URL.`);
  }
  const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
  if (url.username || url.password || url.search || url.hash || !(url.protocol === "https:" || (url.protocol === "http:" && loopback))) {
    throw new HeavenError("invalid", `baseUrl must be https://HOST, or http:// on a loopback address for local tests; got ${JSON.stringify(baseUrl)}.`);
  }
  return url.origin;
}

/** A request ID for a change, made before it is sent so a lost answer can be asked for again. */
export function newRequestId(): string {
  return globalThis.crypto.randomUUID();
}

async function answer<T>(response: Response, spec: RequestSpec): Promise<Answer<T>> {
  const headerId = response.headers.get("Heaven-Request-Id") ?? undefined;
  const exit = response.headers.get("Heaven-Exit-Status");
  if (SANDBOX_FILES.test(spec.path) && spec.method === "GET" && response.status === 200) {
    return { data: new Uint8Array(await response.arrayBuffer()) as T, status: 200, requestId: headerId, exitStatus: undefined };
  }
  const text = await response.text();
  let body: { version?: number; data?: T; error?: ServerError } | undefined;
  try {
    const value = JSON.parse(text);
    if (bareJson(spec.path) && value && typeof value === "object") {
      if (response.ok) body = { version: 1, data: value };
      else if (typeof value.error === "string") body = { error: { kind: value.code, message: value.error } };
      else body = value;
    } else body = value;
  } catch {
    body = undefined;
  }
  const error = body?.error;
  if (error && typeof error.kind === "string" && typeof error.message === "string") {
    const retryHeader = Number(response.headers.get("Retry-After"));
    throw new HeavenError(error.kind, error.message, {
      status: response.status,
      requestId: error.request_id ?? spec.requestId ?? headerId,
      operationId: error.operation_id,
      url: error.url,
      action: error.action,
      retryAfter: error.retry_after ?? (Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : undefined),
      error,
    });
  }
  if (response.ok && body && body.version === 1 && "data" in body) {
    return { data: body.data as T, status: response.status, requestId: headerId ?? spec.requestId, exitStatus: exit === null ? undefined : Number(exit) };
  }
  // Not the lobby's answer: a proxy's page, or one cut short.
  const kind: ErrorKind = spec.method === "GET" ? "unavailable" : "unknown";
  const outcome = kind === "unknown" ? unknownOutcome(spec.requestId) : "Nothing changed; send it again.";
  throw new HeavenError(kind, `Heaven's answer couldn't be read (HTTP ${response.status}). ${outcome}`, {
    status: response.status,
    requestId: spec.requestId ?? headerId,
  });
}

// A sandbox's files, answered as raw bytes and given the longer timeout.
const SANDBOX_FILES = /^\/v1\/sandboxes\/[A-Za-z0-9_-]{1,64}\/files$/;

// The project and sandbox routes answer bare JSON, not the /v1 envelope.
function bareJson(path: string): boolean {
  return path === "/v1/snapshots" || path.startsWith("/v1/snapshots/")
    || path === "/v1/sandboxes" || path.startsWith("/v1/sandboxes/") || path.startsWith("/v1/sandbox-tickets/")
    || path === "/v1/project/" || path === "/v1/project/wallet";
}

// No answer arrived. A read changed nothing; a change may have been
// accepted before the connection broke, so its outcome is unknown.
function lost(spec: RequestSpec, timedOut: boolean, cause: unknown): HeavenError {
  const why = timedOut ? "Heaven didn't answer in time" : "Couldn't reach Heaven";
  if (spec.method === "GET") {
    return new HeavenError("unavailable", `${why}. Nothing changed; send it again.`, { requestId: spec.requestId, cause });
  }
  return new HeavenError("unknown", `${why}, so the outcome is unknown. ${unknownOutcome(spec.requestId)}`, { requestId: spec.requestId, cause });
}

function unknownOutcome(requestId: string | undefined): string {
  return requestId === undefined
    ? "It may have been done: check before sending it again."
    : `Send it again with request ID ${requestId} to get its answer without doing it twice.`;
}

// How long a request's own `wait` may hold its answer: `true` is up to 10
// minutes, a duration that long; `operation view` waits its `timeout`.
function waitBudget(fields: Fields): number {
  const wait = fields.wait;
  if (wait === true) return typeof fields.timeout === "string" ? (duration(fields.timeout) ?? MAX_WAIT_MS) : MAX_WAIT_MS;
  if (typeof wait === "string") return duration(wait) ?? MAX_WAIT_MS;
  return 0;
}

// A Go duration such as 90s, 2m or 1m30s, in milliseconds.
function duration(text: string): number | undefined {
  const units: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
  let total = 0;
  let rest = text.trim();
  if (!rest) return undefined;
  while (rest) {
    const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)/.exec(rest);
    if (!m) return undefined;
    total += Number(m[1]) * units[m[2]!]!;
    rest = rest.slice(m[0].length);
  }
  return total;
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason)), { once: true });
  });
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
