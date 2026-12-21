import { HeavenError, type ErrorKind, type ServerError } from "./errors.ts";
import { projectLogin } from "./login.ts";
import { Sandboxes } from "./sandboxes.ts";


export const VERSION = "0.11.0";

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
  /** Such as `/v1/sandboxes`. */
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

const MAX_WAIT_MS = 10 * 60_000;
const RESEND_AFTER_MS = 1000;

export class Heaven {
  readonly baseUrl: string;
  /** Create a Linux sandbox or reconnect to one. */
  readonly sandboxes: Sandboxes;
  readonly #apiKey: string | undefined;
  readonly #readLogin?: () => ReturnType<typeof projectLogin>;
  #login?: ReturnType<typeof projectLogin>;
  readonly #timeoutMs: number;
  readonly #sandboxFileTimeoutMs: number;
  readonly #retries: number;
  readonly #fetch: typeof fetch;
  readonly #userAgent: string;
  readonly #origin: string;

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

}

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
