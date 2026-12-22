import { HeavenError, type ErrorDetails } from "./errors.ts";
import { projectLogin } from "./login.ts";
import { Sandboxes } from "./sandboxes.ts";

export const VERSION = "0.12.0";

export type Fields = Record<string, unknown>;

export interface HeavenOptions {
  /** A project key. Defaults to `HEAVEN_API_KEY`. In Node.js, a client without a key or base URL uses the project saved by `hvn auth login`. */
  apiKey?: string;
  /**
   * Heaven's address. Defaults to `https://` + `HEAVEN_DOMAIN`, else
   * `https://heaven.dev`. HTTPS, or HTTP to a loopback address for tests.
   */
  baseUrl?: string;
  /** How long one answer may take, in milliseconds, before any wait that the request asks for. Defaults to 90,000 for sandbox files and 60,000 for other requests. */
  timeoutMs?: number;
  /**
   * How many more times a request is sent when Heaven is busy or
   * restarting, or when the connection is lost. Default 3. A change always
   * carries the same idempotency key, so it is never done twice. Waits,
   * streams and copies that have begun go on for up to 5 minutes.
   */
  maxRetries?: number;
  /** The `fetch` to send with. Defaults to the global one. */
  fetch?: typeof fetch;
  /** Sent as `User-Agent` where the runtime allows it. */
  userAgent?: string;
}

/** Per-call options. */
export interface CallOptions {
  /** Abandons the request. A change that Heaven already accepted carries on. */
  signal?: AbortSignal;
}

/** Options of a change. */
export interface ChangeOptions extends CallOptions {
  /**
   * 1 to 64 letters, digits, dashes or underscores. Sending the same change
   * with it again answers the first one and never does it twice. Save your
   * own to repeat a change after your program restarts.
   */
  idempotencyKey?: string;
}

/** A request to an address of the API that has no method of its own. */
export interface RequestSpec extends ChangeOptions {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  /** Such as `/v2/sandboxes`. */
  path: string;
  /** Query fields. */
  query?: Fields;
  /** A JSON body, or raw bytes. */
  body?: Fields | Uint8Array;
  /** How long Heaven may hold the answer because the request asks it to, in milliseconds. */
  waitMs?: number;
  /** Go on after `maxRetries` for this long, in milliseconds. For work that must outlast a lost connection. */
  reconnectMs?: number;
}

/** The longest wait that the SDK does between two tries. */
const MAX_RETRY_SECONDS = 60;

/** How long a wait, a stream or a copy goes on without an answer, to outlast a lost connection or a release of ours. */
export const RECONNECT_MS = 300_000;

export class Heaven {
  readonly baseUrl: string;
  /** Create a Linux sandbox or reconnect to one. */
  readonly sandboxes: Sandboxes;
  readonly #apiKey: string | undefined;
  readonly #readLogin?: () => ReturnType<typeof projectLogin>;
  #login?: ReturnType<typeof projectLogin>;
  readonly #timeoutMs: number;
  readonly #fileTimeoutMs: number;
  readonly #maxRetries: number;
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
    this.#fileTimeoutMs = options.timeoutMs ?? 90_000;
    this.#maxRetries = options.maxRetries ?? 3;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#userAgent = options.userAgent ?? `heaven-typescript/${VERSION}`;
    this.sandboxes = new Sandboxes(this);
  }

  /**
   * The headers for a program that opens a private preview. The project key
   * needs the `preview` permission, and the app never sees it. When the app
   * redirects to another site, the answer has that address in
   * `Heaven-Location` and no `Location`, so the key does not go there.
   *
   * ```ts
   * const web = await box.preview(3000);
   * const response = await fetch(web.origin + "/health", { headers: heaven.previewHeaders() });
   * ```
   */
  previewHeaders(): Record<string, string> {
    if (!this.#apiKey) {
      throw new HeavenError("invalid_request", "A private preview needs a project key. Set HEAVEN_API_KEY to one with the preview permission. Your hvn sign-in opens previews only in a browser.");
    }
    return { "Heaven-Api-Key": this.#apiKey };
  }

  /**
   * Send one request and return its answer, or throw a {@link HeavenError}.
   * Every other method is built on it.
   */
  async request<T = unknown>(spec: RequestSpec): Promise<T> {
    let url = this.#url(spec.path, spec.query);
    const headers: Record<string, string> = { Accept: "application/json", "User-Agent": this.#userAgent };
    if (this.#apiKey) headers.Authorization = `Bearer ${this.#apiKey}`;
    if (this.#readLogin) {
      const login = await (this.#login ??= this.#readLogin());
      if (url.searchParams.getAll("project").some(id => id !== login.project)) {
        throw new HeavenError("invalid_request", "Choose the project with hvn project use.");
      }
      url = new URL("https://" + login.host + url.pathname + url.search);
      url.searchParams.set("project", login.project);
      headers.Authorization = "Bearer " + login.token;
    }
    const key = spec.method === "GET" ? undefined : (spec.idempotencyKey ?? newIdempotencyKey());
    if (key !== undefined) headers["Idempotency-Key"] = key;
    let body: string | Uint8Array | undefined;
    if (spec.body instanceof Uint8Array) {
      body = spec.body;
      headers["Content-Type"] = "application/octet-stream";
    } else if (spec.body !== undefined) {
      body = JSON.stringify(spec.body);
      headers["Content-Type"] = "application/json";
    }
    const file = SANDBOX_FILES.test(spec.path);
    const timeoutMs = (file ? this.#fileTimeoutMs : this.#timeoutMs) + (spec.waitMs ?? 0);
    let lost: number | undefined;
    for (let attempt = 0; ; attempt++) {
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = spec.signal ? AbortSignal.any([spec.signal, timeout]) : timeout;
      let refused: Refusal;
      try {
        const response = await this.#fetch(url, { method: spec.method, headers, body: body as BodyInit | undefined, signal, redirect: "error" });
        const result = await answer<T>(response, key, file && spec.method === "GET");
        if ("data" in result) return result.data;
        refused = result;
      } catch (cause) {
        if (spec.signal?.aborted) throw spec.signal.reason;
        const why = timeout.aborted ? "Heaven did not answer in time." : "The connection to Heaven failed.";
        refused = { again: true, error: noAnswer(why, key, { cause }) };
      }
      const { again, error } = refused;
      lost ??= performance.now();
      const more = attempt < this.#maxRetries || performance.now() - lost < (spec.reconnectMs ?? 0);
      if (!again || !more || (error.retryAfterSeconds ?? 0) > MAX_RETRY_SECONDS) throw error;
      await sleep(retryDelay(attempt, error.retryAfterSeconds), spec.signal);
    }
  }

  // Only a path on the configured origin: an absolute or protocol-relative
  // one (`//host`, `/\\host`) would carry the key to another host.
  #url(path: string, query: Fields | undefined): URL {
    const url = /^\/(?![\/\\])/.test(path) ? new URL(path, this.baseUrl + "/") : undefined;
    if (!url || url.origin !== this.#origin || url.pathname !== path || path.includes("%")) {
      throw new HeavenError("invalid_request", `${JSON.stringify(path)} is not a path on ${this.#origin}. Nothing was sent.`);
    }
    for (const [name, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null) url.searchParams.append(name, String(value));
    }
    return url;
  }
}

function checkedOrigin(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new HeavenError("invalid_request", `baseUrl ${JSON.stringify(baseUrl)} is not a URL.`);
  }
  const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
  if (url.username || url.password || url.search || url.hash || !(url.protocol === "https:" || (url.protocol === "http:" && loopback))) {
    throw new HeavenError("invalid_request", `baseUrl must be https://HOST, or http:// on a loopback address for local tests. This is ${JSON.stringify(baseUrl)}.`);
  }
  return url.origin;
}

/** A new key for a change. Make it before you send the change, and save it if you may need to send it again. */
export function newIdempotencyKey(): string {
  return globalThis.crypto.randomUUID();
}

/** A request that failed. `again` says that the same one can be sent again. */
interface Refusal {
  again: boolean;
  error: HeavenError;
}

/** The `error` object as Heaven sends it. */
interface Problem {
  code: string;
  message: string;
  field?: string;
  permission?: string;
  state?: string;
  run?: string;
  limit?: number;
  missing_micros?: number;
  retry_after_seconds?: number;
}

async function answer<T>(response: Response, key: string | undefined, raw: boolean): Promise<{ data: T } | Refusal> {
  if (raw && response.status === 200) return { data: new Uint8Array(await response.arrayBuffer()) as T };
  const text = await response.text();
  let body: { error?: Problem } | undefined;
  try {
    body = JSON.parse(text);
  } catch {}
  const { status } = response;
  if (response.ok && body && typeof body === "object") return { data: body as T };
  const e = body?.error;
  if (e && typeof e.code === "string" && typeof e.message === "string") {
    // This field alone says that the same request can be sent again.
    const retryAfterSeconds = e.retry_after_seconds;
    return {
      again: retryAfterSeconds !== undefined,
      error: new HeavenError(e.code, e.message, {
        status, retryAfterSeconds, field: e.field, permission: e.permission, state: e.state, run: e.run, limit: e.limit,
        missingMicros: e.missing_micros, idempotencyKey: key,
      }),
    };
  }
  // A proxy's page, or an answer that was cut short.
  const again = response.ok || status === 502 || status === 503 || status === 504;
  return { again, error: noAnswer(`HTTP ${status} came back without an answer from Heaven.`, key, { status }) };
}

// A read changed nothing. A change may have been made before its answer
// was lost.
function noAnswer(why: string, key: string | undefined, details: ErrorDetails): HeavenError {
  const next = key === undefined
    ? "Try again in a moment."
    : `The change may or may not have been made. Send it again with idempotency key ${key} to find out. It is never made twice.`;
  return new HeavenError("no_answer", `${why} ${next}`, { ...details, idempotencyKey: key });
}

/**
 * How long to wait before sending again, in milliseconds: half to one and a
 * half times 0.5, 1, 2 seconds and so on, after what Heaven asks for.
 * Callers that were refused together must not come back together.
 */
export function retryDelay(attempt: number, retryAfterSeconds = 0): number {
  return retryAfterSeconds * 1000 + Math.min(500 * 2 ** attempt, 5000) * (0.5 + Math.random());
}

// Requests that carry a file, which get the longer timeout.
const SANDBOX_FILES = /^\/v2\/sandboxes\/[A-Za-z0-9_-]{1,64}\/(files|transfer)$/;

/** Wait, or throw the signal's reason as soon as it aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const stop = () => (clearTimeout(timer), reject(signal!.reason));
    const timer = setTimeout(() => (signal?.removeEventListener("abort", stop), resolve()), ms);
    signal?.addEventListener("abort", stop, { once: true });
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
