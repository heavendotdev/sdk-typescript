import type { TestContext } from "node:test";
import { Heaven, type HeavenOptions } from "../src/index.ts";

export interface Seen {
  method: string;
  url: URL;
  headers: Headers;
  body: Buffer;
  /** The body as JSON, when it was. */
  json: any;
  /** When it was sent, in milliseconds on the test's clock. */
  at: number;
}

export type Reply =
  | { status?: number; json: unknown }
  | { status?: number; text: string }
  | { status?: number; bytes: Uint8Array }
  /** The connection fails. */
  | "drop"
  /** Never answer. */
  | "hang";

/** A client whose requests go to `answer`. */
export function serve(answer: (req: Seen, n: number) => Reply | Promise<Reply>, options: HeavenOptions = {}) {
  const seen: Seen[] = [];
  const heaven = new Heaven({
    apiKey: "project-key", baseUrl: "http://localhost", ...options,
    fetch: async (url, init) => {
      const req = new Request(url, init);
      const body = Buffer.from(await req.arrayBuffer());
      const json = req.headers.get("content-type") === "application/json" ? JSON.parse(body.toString()) : undefined;
      const request = { method: req.method, url: new URL(req.url), headers: req.headers, body, json, at: performance.now() };
      seen.push(request);
      if (seen.length > 100) throw new Error("the client never stops sending");
      const reply = await answer(request, seen.length);
      if (reply === "drop") throw new TypeError("fetch failed");
      if (reply === "hang") {
        const signal = init!.signal!;
        signal.throwIfAborted();
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      }
      if ("json" in reply) return Response.json(reply.json, { status: reply.status });
      return new Response("text" in reply ? reply.text : reply.bytes as BodyInit, { status: reply.status });
    },
  });
  return { heaven, seen, paths: () => seen.map(r => `${r.method} ${r.url.pathname}${r.url.search}`) };
}

/**
 * A clock that only moves when the client waits, so that no test takes real
 * time. AbortSignal.timeout uses a timer of its own, so it is replaced too.
 */
export function clock(t: TestContext): (ms: number) => void {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  t.mock.method(performance, "now", () => Date.now());
  const schedule = globalThis.setTimeout;
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    const controller = new AbortController();
    schedule(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms);
    return controller.signal;
  });
  t.mock.method(globalThis, "setTimeout", (callback: () => void, ms: number) => {
    const timer = schedule(callback, ms);
    queueMicrotask(() => t.mock.timers.tick(ms));
    return timer;
  });
  return ms => t.mock.timers.tick(ms);
}

/** A refusal as Heaven sends it. */
export function refusal(status: number, code: string, more: Record<string, unknown> = {}): Reply {
  return { status, json: { error: { code, message: `Refused with ${code}.`, ...more } } };
}

const status = {
  sandbox: "s", name: "web", state: "running", reason: null, run: "r", size: "medium", nested: false, template: null, template_digest: null,
  labels: {}, created_at: "2026-12-21T17:20:04Z", queued_at: null, queue_expires_at: null, started_at: null,
  stopped_at: null, stop_at: null, idle_timeout_seconds: 3600, idle_pause_at: null, cost: null,
};

export function sandbox(state: string, more: Record<string, unknown> = {}): { json: any } {
  return { json: { ...status, state, ...more } };
}

export function job(state: string, more: Record<string, unknown> = {}): { json: any } {
  return { json: {
    sandbox: "s", job: "j", state, reason: null, exit_code: state === "finished" ? 0 : null, stdout: "", stderr: "", encoding: "utf-8",
    truncated: false, stdout_bytes: 0, stderr_bytes: 0, next: "0.0", ...more,
  } };
}
