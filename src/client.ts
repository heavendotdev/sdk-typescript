import { AGENTS, problem } from "./contract.ts";
import { HeavenError, type ErrorDetails } from "./errors.ts";
import { projectLogin } from "./login.ts";
import { Sandboxes } from "./sandboxes.ts";

export const VERSION = "0.13.1";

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
   * restarting, or when the connection is lost. Default 5. A change always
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
   *
   * A key belongs to one operation. Do not share it between programs or calls
   * that run at the same time: a `create` or `fork` that gives up deletes a
   * sandbox that is still in the queue, also one that another call with this
   * key waits for.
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
  /**
   * What happens if a request that is not a GET arrives twice. A `read`
   * changes nothing, so its errors never have `outcomeUnknown`. A `key`, the
   * default, is a change that is made once for each idempotency key. `fields`
   * is a change that can be repeated as it is.
   */
  idempotency?: "read" | "key" | "fields";
  /** Go on after `maxRetries` for this long, in milliseconds. For work that must outlast a lost connection. */
  reconnectMs?: number;
}

/** The longest wait that the SDK does between two tries. */
const MAX_RETRY_SECONDS = 60;

/** How long a wait, a stream or a copy goes on without an answer, to outlast a lost connection or a release of ours. */
export const RECONNECT_MS = 300_000;

interface Process {
  env?: Record<string, string | undefined>;
  platform?: string;
  arch?: string;
  versions?: Record<string, string | undefined>;
}

/**
 * The headers that say which SDK, system, runtime and coding agent send a
 * request, or only the SDK after `DO_NOT_TRACK`. Deno asks its user before a
 * program reads a variable, so there and in a browser it is only the SDK too.
 */
export function about(proc: Process | undefined): Record<string, string> {
  const sdk = `heaven-typescript/${VERSION}`;
  const { env, platform, arch, versions } = proc ?? {};
  if (!env || !versions?.node || versions.deno) return { "User-Agent": sdk };
  if (env.DO_NOT_TRACK && env.DO_NOT_TRACK !== "0") return { "User-Agent": sdk, DNT: "1" };
  const words = [platform, arch, versions.bun ? `bun/${versions.bun}` : `node/${versions.node}`];
  const agent = AGENTS.find(([variable]) => env[variable]);
  if (agent) words.push(agent[1]);
  return { "User-Agent": `${sdk} (${words.join("; ")})` };
}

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
  readonly #about: Record<string, string>;
  readonly #origin: string;

  constructor(options: HeavenOptions = {}) {
    const proc = (globalThis as { process?: Process }).process;
    const env = proc?.env ?? {};
    // A key read from a file often ends in a newline. An error about any
    // other character must not repeat the key.
    this.#apiKey = (options.apiKey ?? env.HEAVEN_API_KEY)?.trim();
    if (this.#apiKey === "") throw new HeavenError("invalid_request", "Pass apiKey or set HEAVEN_API_KEY.");
    if (this.#apiKey !== undefined && /[^!-~]/.test(this.#apiKey)) {
      throw new HeavenError("invalid_request", "The project key has a space or another character that keys do not have. Copy the key again.");
    }
    if (this.#apiKey === undefined && options.baseUrl === undefined && proc?.platform) {
      const { HOME, XDG_CONFIG_HOME, LOCALAPPDATA, HEAVEN_DOMAIN, HEAVEN_PROJECT_ID } = env;
      const platform = proc.platform;
      this.#readLogin = () => projectLogin({ HOME, XDG_CONFIG_HOME, LOCALAPPDATA, HEAVEN_DOMAIN, HEAVEN_PROJECT_ID }, platform);
    }
    this.baseUrl = (options.baseUrl ?? `https://${env.HEAVEN_DOMAIN || "heaven.dev"}`).replace(/\/+$/, "");
    this.#origin = checkedOrigin(this.baseUrl);
    this.#timeoutMs = options.timeoutMs ?? 60_000;
    this.#fileTimeoutMs = options.timeoutMs ?? 90_000;
    this.#maxRetries = options.maxRetries ?? 5; // Together at least 6 seconds, which outlasts a restart of the API.
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#about = about(proc);
    if (options.userAgent !== undefined) this.#about["User-Agent"] = options.userAgent;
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
    const headers: Record<string, string> = { Accept: "application/json", ...this.#about };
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
    const read = key === undefined || spec.idempotency === "read";
    const change = read ? undefined : { key, asIs: spec.idempotency === "fields" };
    const file = SANDBOX_FILES.test(spec.path);
    const timeoutMs = (file ? this.#fileTimeoutMs : this.#timeoutMs) + (spec.waitMs ?? 0);
    let lost: number | undefined;
    // One answer that leaves it open whether the change was made is enough. What Heaven says of a later try does not settle it.
    let unknown = false;
    for (let attempt = 0; ; attempt++) {
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = spec.signal ? AbortSignal.any([spec.signal, timeout]) : timeout;
      let refused: Refusal;
      try {
        const response = await this.#fetch(url, { method: spec.method, headers, body: body as BodyInit | undefined, signal, redirect: "error" });
        const result = await answer<T>(response, change, file && spec.method === "GET");
        if ("data" in result) return result.data;
        refused = result;
      } catch (cause) {
        if (spec.signal?.aborted) throw spec.signal.reason;
        const why = timeout.aborted ? "Heaven did not answer in time." : "The connection to Heaven failed.";
        refused = { again: true, error: noAnswer(why, change, { cause }) };
      }
      const { again, error } = refused;
      unknown ||= error.outcomeUnknown === true;
      lost ??= performance.now();
      const more = attempt < this.#maxRetries || performance.now() - lost < (spec.reconnectMs ?? 0);
      if (!again || !more || (error.retryAfterSeconds ?? 0) > MAX_RETRY_SECONDS) {
        throw Object.assign(error, { attempts: attempt + 1, outcomeUnknown: unknown || undefined });
      }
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

/** What an error has to say about a change. A read has nothing of it. */
export interface Change {
  key: string;
  /** It can be repeated as it is, whatever its key. */
  asIs?: boolean;
}

async function answer<T>(response: Response, change: Change | undefined, raw: boolean): Promise<{ data: T } | Refusal> {
  if (raw && response.status === 200) return { data: new Uint8Array(await response.arrayBuffer()) as T };
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {}
  const { status } = response;
  if (response.ok && body && typeof body === "object") return { data: body as T };
  const refused = problem(body);
  if (refused) {
    const { code, message, field, permission, state, run, limit, missing_micros: missingMicros, retry_after_seconds: retryAfterSeconds, idempotency_key: _, outcome_unknown: sent, ...more } = refused as typeof refused & { outcome_unknown?: unknown };
    return {
      // This field alone says that the same request can be sent again.
      again: retryAfterSeconds !== undefined,
      error: new HeavenError(code, message, {
        status, retryAfterSeconds, field, permission, state, run, limit, missingMicros, idempotencyKey: change?.key,
        // Heaven can answer 503 after it accepted a change. Or it says of an earlier request with this key that it was sent on.
        outcomeUnknown: (change !== undefined && (status >= 500 || code === "outcome_unknown" || sent === true)) || undefined,
        details: Object.keys(more).length ? more : undefined,
      }),
    };
  }
  // A proxy's page, or an answer that was cut short. Cloudflare answers 520
  // to 530 of its own while it cannot reach Heaven.
  const again = response.ok || status >= 500;
  return { again, error: noAnswer(`HTTP ${status} came back without an answer from Heaven.`, change, { status }) };
}

// A read changed nothing. A change may have been made before its answer
// was lost.
export function noAnswer(why: string, change: Change | undefined, details: ErrorDetails = {}): HeavenError {
  const next = change === undefined
    ? "Try again in a moment."
    : `The change may or may not have been made. ${change.asIs ? "It is safe to do the same again." : `Send it again with idempotency key ${change.key} to find out. It is never made twice.`}`;
  return new HeavenError("no_answer", `${why} ${next}`, { ...details, idempotencyKey: change?.key, outcomeUnknown: change && true });
}

/** What an answer must say. Without this, `undefined` could pass for "no", and that or `""` for the digest that guards the next edit. `change` is for the answer to one. */
export function said<T>(value: T | null | undefined, what: string, change?: Change): T {
  if (value === null || value === undefined || value === "") throw noAnswer(`Heaven's answer does not say ${what}.`, change);
  return value;
}

/** Where the next page is. An older Heaven has only `next` for files. */
interface Page {
  next_cursor?: string | null;
  next?: string;
}

/**
 * Every page of a list, each only when it is asked for. A short or empty page
 * is not the end: only a missing cursor is. One that was followed before
 * would go round for ever, so it is an error.
 */
export async function* pages<T extends Page>(read: (cursor: string | undefined) => Promise<T>): AsyncGenerator<T, void, undefined> {
  const followed = new Set<string>();
  for (let cursor: string | undefined; ;) {
    const page = await read(cursor);
    yield page;
    const next = page.next_cursor || page.next;
    if (!next) return;
    if (followed.has(next)) throw noAnswer("Heaven's answer leads back to a page that was already read, so the list is not complete.", undefined);
    followed.add(cursor = next);
  }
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

/** The contract's `decoded` gives the same bytes. This takes a millisecond for a chunk of a copy, where that takes 28. */
export function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
