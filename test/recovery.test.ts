// A change that Heaven accepted outlasts status reads that fail for a while.
// The same cases run in every SDK: eight seconds of errors, then the original
// sandbox, with no second create and no delete.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { type Heaven, HeavenError, type Sandbox, SandboxFailed, type SandboxStartOptions, SandboxTimeout } from "../src/index.ts";
import { clock, refusal, sandbox, serve, type Reply, type Seen } from "./server.ts";

const OUTAGES: Record<string, Reply> = {
  "Heaven restarting": refusal(503, "unavailable", { retry_after_seconds: 2 }),
  "a proxy's 502": { status: 502, text: "<html>Bad gateway</html>" },
  "Cloudflare without Heaven": { status: 530, text: "<html>error code: 1033</html>" },
  "Cloudflare timing out": { status: 524, text: "<html>A timeout occurred</html>" },
  "a proxy's 500": { status: 500, text: "<html>Internal Server Error</html>" },
  "a lost connection": "drop",
};

type Call = (heaven: Heaven, box: Sandbox | undefined, options?: SandboxStartOptions) => Promise<Sandbox>;

// What each change sends, the state it starts from and how to call it.
const CHANGES: Record<string, [string, string | undefined, Call]> = {
  create: ["POST /v2/sandboxes", undefined, (heaven, _, o) => heaven.sandboxes.create({ name: "web", ...o })],
  start: ["POST /v2/sandboxes/s/start", "stopped", (_, box, o) => box!.start(o)],
  resume: ["POST /v2/sandboxes/s/resume", "paused", (_, box, o) => box!.resume(o)],
  fork: ["POST /v2/sandboxes/s/fork", "stopped", (_, box, o) => box!.fork({ name: "copy", ...o })],
};

interface Outage {
  seconds?: number;
  reply?: Reply;
  /** Every request fails, not only status reads. */
  everything?: boolean;
}

/** A server that accepts each change, then fails status reads, or every request, for a while after it. */
async function outage(change: string, { seconds = 8, reply = OUTAGES["Heaven restarting"]!, everything = false }: Outage = {}) {
  const [line, before, call] = CHANGES[change]!;
  const made = new Map<string, number>();
  let began: number | undefined;
  let target = "s";
  const server = serve((r) => {
    const down = began !== undefined && performance.now() < began + seconds * 1000;
    if (down && (everything || r.url.pathname.startsWith("/v2/runs/"))) return reply;
    if (r.method === "DELETE") return sandbox("deleted", { sandbox: target });
    if (r.method === "POST") {
      // A fork makes a sandbox of its own.
      began = performance.now();
      target = r.url.pathname.endsWith("/fork") ? "c" : "s";
      const key = r.headers.get("idempotency-key")!;
      if (!made.has(key)) made.set(key, made.size);
      return sandbox("queued", { sandbox: target, run: `r${made.get(key)}` });
    }
    if (r.url.pathname.startsWith("/v2/runs/")) return sandbox("running", { sandbox: target, run: r.url.pathname.split("/").at(-1) });
    return sandbox(before ?? "running");
  });
  const box = before ? await server.heaven.sandboxes.get("s") : undefined;
  return {
    ...server, line, made, began: () => began!,
    /** Heaven goes away now, before any change. */
    away: () => { began = performance.now(); },
    call: (options: SandboxStartOptions = {}) => call(server.heaven, box, options),
    changes: () => server.seen.filter((r: Seen) => r.method !== "GET").map(r => `${r.method} ${r.url.pathname}`),
  };
}

function recovered(o: Awaited<ReturnType<typeof outage>>, result: Sandbox) {
  assert.equal(result.state, "running");
  assert.equal(result.run, "r0");
  assert.deepEqual(o.changes(), [o.line]);
  assert.equal(o.made.size, 1);
  assert(o.seen.at(-1)!.at - o.began() >= 8000, "the outage did not last");
}

test("eight seconds of failed status reads end in the original sandbox", async (t: TestContext) => {
  clock(t);
  for (const change of Object.keys(CHANGES)) {
    for (const [name, reply] of Object.entries(OUTAGES)) {
      const o = await outage(change, { reply });
      await t.test(`${change} through ${name}`, async () => recovered(o, await o.call()));
    }
  }
});

test("a detached change is followed through the outage by its handle", async (t) => {
  clock(t);
  for (const change of Object.keys(CHANGES)) {
    const o = await outage(change);
    const accepted = await o.call({ wait: false });
    assert.equal(accepted.state, "queued");
    recovered(o, await accepted.wait());
  }
});

test("a wait that ends during the outage says so, and goes on from its handle", async (t) => {
  clock(t);
  for (const change of Object.keys(CHANGES)) {
    const o = await outage(change);
    const err = await o.call({ timeoutMs: 3000 }).catch((e: unknown) => e);
    assert(err instanceof SandboxTimeout, change);
    if (change === "create" || change === "fork") {
      // Nobody got the new sandbox, so it must not start later.
      assert.match(err.message, /so it was deleted/);
      assert.equal(o.changes().at(-1), `DELETE /v2/sandboxes/${change === "fork" ? "c" : "s"}`);
    } else {
      assert(!o.changes().some(line => line.startsWith("DELETE")));
      recovered(o, await (err.handle as Sandbox).wait());
    }
  }
});

test("aborting during the outage ends the wait at once, and deletes only a new sandbox", async (t) => {
  clock(t);
  for (const change of Object.keys(CHANGES)) {
    const o = await outage(change);
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 2000);
    await assert.rejects(o.call({ signal: abort.signal }), { name: "AbortError" });
    assert(performance.now() - o.began() < 2500, "the abort waited for the outage");
    const deleted = o.changes().filter(line => line.startsWith("DELETE"));
    assert.deepEqual(deleted, change === "create" ? ["DELETE /v2/sandboxes/s"] : change === "fork" ? ["DELETE /v2/sandboxes/c"] : []);
  }
});

test("a new sandbox that cannot be deleted is named in the error", async (t) => {
  clock(t);
  const o = await outage("create", { seconds: 1000, everything: true });
  await assert.rejects(o.call({ timeoutMs: 3000 }), { code: "cleanup_failed", run: "r0", message: /^Sandbox s did not start, and deleting it failed/ });
  assert.equal(o.made.size, 1);
});

test("a change whose answer was lost is sent again with its key, and made once", async (t) => {
  clock(t);
  for (const change of Object.keys(CHANGES)) {
    const o = await outage(change, { reply: "drop", seconds: 30, everything: true });
    o.away();
    const err = await o.call().catch((e: unknown) => e);
    assert(err instanceof HeavenError && err.code === "no_answer", change);
    const key = err.idempotencyKey!;
    assert.match(err.message, new RegExp(`Send it again with idempotency key ${key}`));
    await new Promise(resolve => setTimeout(resolve, 30_000));
    const result = await o.call({ idempotencyKey: key });
    assert.deepEqual([result.state, result.run], ["running", "r0"]);
    assert.deepEqual(new Set(o.seen.filter(r => r.method === "POST").map(r => r.headers.get("idempotency-key"))), new Set([key]));
    assert.equal(o.made.size, 1);
    assert(!o.changes().some(line => line.startsWith("DELETE")));
  }
});

test("a refusal during the wait is not an outage", async (t) => {
  clock(t);
  // Heaven answered, and the same read would be refused again.
  const o = await outage("start", { reply: refusal(403, "permission_missing") });
  await assert.rejects(o.call(), { code: "permission_missing", run: "r0" });
  assert.equal(performance.now(), 0);
});

test("a start that waited too long for room says so and deletes nothing", async (t) => {
  clock(t);
  const expired = { code: "queue_expired", message: "There was no room for it in time." };
  for (const [change, [, before, call]] of Object.entries(CHANGES)) {
    const after = before === undefined || change === "fork" ? "failed" : before;
    const replies = [sandbox(before ?? "running"), sandbox("queued"), sandbox("queued"), sandbox(after, { reason: expired })];
    const { heaven, seen } = serve(() => replies.shift() ?? refusal(500, "not_scripted"));
    const box = await heaven.sandboxes.get("s");
    await assert.rejects(call(heaven, box, { queueTimeoutSeconds: 60 }), (err: unknown) => {
      assert(err instanceof SandboxFailed);
      assert.deepEqual([err.state, err.handle.reason?.code], [after, "queue_expired"]);
      return true;
    });
    assert.equal(seen[1]!.json.queue_timeout_seconds, 60);
    assert(!seen.some(r => r.method === "DELETE"));
  }
});
