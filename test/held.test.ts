// Held command replies: one request per command, the same job after a lost
// reply, the caller's deadline, cancellation and servers that cannot hold.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Heaven, HeavenError, SandboxTimeout } from "../src/index.ts";
import { serve, type Reply, type Seen } from "./server.ts";

const running = { sandbox: "s", ticket: "t", phase: "running", pending: false };
const oldServer: Reply = { status: 400, json: { code: "invalid", error: "Check the field names and types for this request in /docs/reference/endpoints." } };
const done = (job: string, exit_code = 0, output = ""): Reply => ({ json: { sandbox: "s", job, pending: false, exit_code, output } });
const pending = (job: string): Reply => ({ status: 202, json: { sandbox: "s", job, pending: true } });

// Move time only when the client asks to sleep or the fake holds a reply.
// AbortSignal.timeout uses an internal timer, so put it on the same clock.
function timedServer(t: TestContext): typeof serve {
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

  // Keep the HTTP stack's own timers out of the fake clock.
  return async answer => {
    const seen: Seen[] = [];
    const heaven = new Heaven({ apiKey: "heaven1.test", baseUrl: "http://localhost", fetch: async (url, init) => {
      const req = new Request(url, init);
      const body = Buffer.from(await req.arrayBuffer());
      const headers: Seen["headers"] = {};
      req.headers.forEach((value, name) => { headers[name] = value; });
      const request = { method: req.method, url: new URL(req.url), headers,
        body, json: body.length ? JSON.parse(body.toString()) : undefined };
      seen.push(request);
      assert(seen.length <= 17, "polling without advancing the clock");
      const reply = await answer(request, seen.length);
      assert(typeof reply === "object" && "json" in reply);
      return Response.json(reply.json, { status: reply.status, headers: reply.headers });
    } });
    return { heaven, seen, close: async () => {} };
  };
}

/** One command request: method, job ID, the wait it asked for and when. */
type Held = { method: string; job: string; wait?: number; at: number };

/** Serves sandbox s, handing each exec and result request to `reply`. */
async function commands(reply: (h: Held) => Reply | Promise<Reply>, start = serve) {
  const requests: Held[] = [];
  const runs = new Map<string, number>();
  const server = await start((req: Seen) => {
    if (req.url.pathname === "/v1/sandboxes/s") return { json: running };
    let h: Held;
    if (req.method === "POST") {
      assert.equal(req.json.job, req.headers["idempotency-key"]);
      h = { method: "POST", job: req.json.job, wait: req.json.wait_seconds, at: performance.now() };
    } else {
      const wait = req.url.searchParams.get("wait_seconds");
      h = { method: "GET", job: req.url.pathname.split("/").pop()!, wait: wait === null ? undefined : Number(wait), at: performance.now() };
    }
    requests.push(h);
    return reply(h);
  });
  const shape = () => requests.map(({ method, job, wait }) => [method, job, wait]);
  const run = (job: string) => runs.set(job, (runs.get(job) ?? 0) + 1);
  return { ...server, requests, runs, run, shape, box: () => server.heaven.sandboxes.connect("s") };
}

test("a command is held and answered in one request", async (t) => {
  const c = await commands(h => done(h.job, 0, "aGk="));
  t.after(c.close);
  const job = await (await c.box()).exec("echo hi", { requestId: "j" });
  assert.equal(job.text, "hi");
  assert.equal(job.exitCode, 0);
  assert.deepEqual(c.shape(), [["POST", "j", 20]]);
});

test("a lost held reply is sent again under the same job and runs once", async (t) => {
  let lost = false;
  const c = await commands(h => {
    if (h.method === "POST" && !c.runs.get(h.job)) c.run(h.job);
    if (h.method === "POST" && !lost) {
      lost = true; // the command ran, then its reply was lost
      return "drop";
    }
    return done(h.job);
  });
  t.after(c.close);
  const job = await (await c.box()).exec("true");
  assert.deepEqual(c.shape(), [["POST", job.job, 20], ["POST", job.job, 20]]);
  assert.equal(c.runs.get(job.job), 1);
});

test("a wait keeps its deadline and a poll's pace", async (t) => {
  const c = await commands(h => pending(h.job), timedServer(t));
  t.after(c.close);
  const box = await c.box();
  await assert.rejects(box.exec("sleep 9", { requestId: "j", timeoutMs: 3500 }), (err: unknown) => {
    assert(err instanceof SandboxTimeout);
    assert.equal(err.handle.pending, true);
    return true;
  });
  assert.equal(performance.now(), 3500);
  assert.deepEqual(c.shape()[0], ["POST", "j", 2]);
  assert.equal(c.requests.length, 14, JSON.stringify(c.shape()));
  c.requests.forEach((h, i) => {
    if (h.wait !== undefined) assert(h.wait * 1000 + 1000 <= 3500 - h.at, JSON.stringify(c.shape()));
    if (i) assert(h.at - c.requests[i - 1]!.at >= 250, JSON.stringify(c.shape()));
  });
  assert.equal(c.requests.at(-1)!.wait, undefined, "held a read with under two seconds left");
});

test("a held exec counts toward the wait's timeout", async (t) => {
  const c = await commands(h => {
    t.mock.timers.tick((h.wait ?? 0) * 1000); // hold for as long as asked
    return pending(h.job);
  }, timedServer(t));
  t.after(c.close);
  const box = await c.box();
  await assert.rejects(box.exec("sleep 9", { requestId: "j", timeoutMs: 3500 }), SandboxTimeout);
  assert.equal(performance.now(), 3500);
  assert.deepEqual(c.shape(), [["POST", "j", 2], ...Array(5).fill(["GET", "j", undefined])]);
});

test("the deadline during a read keeps the pending job", async (t) => {
  const c = await commands(h => h.method === "GET" ? "hang" : pending(h.job));
  t.after(c.close);
  const job = await (await c.box()).exec("true", { requestId: "j", wait: false });
  await assert.rejects(job.wait({ timeoutMs: 1500 }), (err: unknown) =>
    err instanceof SandboxTimeout && err.handle === job && job.pending);
  assert.deepEqual(c.shape(), [["POST", "j", undefined], ["GET", "j", undefined]]);
});

test("aborting ends a held wait at once and leaves the command alone", { timeout: 5000 }, async (t) => {
  const abort = new AbortController();
  const c = await commands(h => {
    if (h.method === "POST") return pending(h.job);
    abort.abort();
    return "hang";
  });
  t.after(c.close);
  const box = await c.box();
  const waiting = box.exec("sleep 9", { requestId: "j", signal: abort.signal });
  await assert.rejects(waiting, (err: unknown) => err instanceof Error && err.name === "AbortError");
  assert.deepEqual(c.shape(), [["POST", "j", 20], ["GET", "j", 20]]);
});

test("an old server runs the command once, then the client polls", async (t) => {
  const c = await commands(h => {
    if (h.wait !== undefined) return oldServer;
    if (h.method === "POST") {
      c.run(h.job);
      return pending(h.job);
    }
    return done(h.job, 3);
  }, timedServer(t));
  t.after(c.close);
  const box = await c.box();
  assert.equal((await box.exec("false", { requestId: "j" })).exitCode, 3);
  assert.equal((await box.exec("true", { requestId: "k" })).exitCode, 3);
  assert.deepEqual(c.shape(), [["POST", "j", 20], ["POST", "j", undefined], ["GET", "j", undefined],
    ["POST", "k", undefined], ["GET", "k", undefined]]);
  assert.deepEqual([c.runs.get("j"), c.runs.get("k")], [1, 1]);
  assert.deepEqual(c.requests.map(h => h.at), [0, 0, 250, 250, 500]);
});

test("an old server's refused result read is sent again without the wait", async (t) => {
  const c = await commands(h => (h.method === "POST" ? pending(h.job) : h.wait !== undefined ? oldServer : done(h.job)), timedServer(t));
  t.after(c.close);
  const job = await (await (await c.box()).exec("true", { requestId: "j", wait: false })).wait();
  assert.equal(job.exitCode, 0);
  assert.deepEqual(c.shape(), [["POST", "j", undefined], ["GET", "j", 20], ["GET", "j", undefined]]);
  assert.equal(performance.now(), 0);
});

test("other refusals are thrown and the client keeps holding", async (t) => {
  const c = await commands(h => (h.job === "j" ? { status: 400, json: { code: "invalid", error: "Provide command for exec." } } : done(h.job)));
  t.after(c.close);
  const box = await c.box();
  await assert.rejects(box.exec("", { requestId: "j" }), (err: unknown) => {
    assert(err instanceof HeavenError);
    assert.equal(err.message, "Provide command for exec.");
    return true;
  });
  await box.exec("true", { requestId: "k" });
  assert.deepEqual(c.shape(), [["POST", "j", 20], ["POST", "k", 20]]);
});

const queued = { ...running, phase: "queued", pending: true };
const closed = { ...running, phase: "closed", outcome: "destroyed" };

test("creation reads the ticket at once and spaces out early pending replies", async (t) => {
  const at: number[] = [];
  const { heaven, seen, close } = await timedServer(t)((_, n) => {
    at.push(performance.now());
    return n < 3 ? { status: 202, json: queued } : { json: running };
  });
  t.after(close);
  const box = await heaven.sandboxes.create({ timeoutMs: 3500 });
  assert.equal(box.status.phase, "running");
  assert.deepEqual(seen.map(r => r.url.search), ["", "?wait_seconds=2", "?wait_seconds=2"]);
  assert.deepEqual(seen[0]!.json, {});
  assert.deepEqual(at, [0, 0, 250]);
});

test("a refused ticket hold repeats only the read and later reads poll", async (t) => {
  const replies: Reply[] = [{ json: queued }, oldServer, { json: queued }, { json: running }];
  const { heaven, seen, close } = await serve(() => replies.shift()!);
  t.after(close);
  assert.equal((await heaven.sandboxes.create()).status.phase, "running");
  assert.deepEqual(seen.map(r => r.method + " " + r.url.pathname + r.url.search), [
    "POST /v1/sandboxes", "GET /v1/sandbox-tickets/t?wait_seconds=20",
    "GET /v1/sandbox-tickets/t", "GET /v1/sandbox-tickets/t",
  ]);
});

test("a lobby that predates held deletes gets one plain retry with the same key, then polls", async (t) => {
  const replies: Reply[] = [{ json: running },
    { status: 400, json: { code: "invalid", error: "Only project goes in the query for DELETE." } },
    { status: 202, json: queued }, { json: closed },
    { json: queued }, { json: running }];
  const { heaven, seen, close } = await serve(() => replies.shift()!);
  t.after(close);
  const box = await heaven.sandboxes.connect("s");
  assert.equal((await box.delete()).status.outcome, "destroyed");
  // Held status reads were available before held deletes.
  assert.equal((await (await heaven.sandboxes.ticket("t")).wait()).status.phase, "running");
  assert.deepEqual(seen.map(r => r.url.search), ["", "?wait_seconds=20", "", "", "", "?wait_seconds=20"]);
  assert.deepEqual(seen.map(r => r.method), ["GET", "DELETE", "DELETE", "GET", "GET", "GET"]);
  const key = seen[1]!.headers["idempotency-key"];
  assert.ok(key);
  assert.equal(seen[2]!.headers["idempotency-key"], key);
});

test("detached deletes are plain and other refusals are returned once", async (t) => {
  const replies: Reply[] = [{ json: running }, { json: queued },
    { status: 400, json: { code: "invalid", error: "DELETE takes no request body." } }, { json: closed }];
  const { heaven, seen, close } = await serve(() => replies.shift()!);
  t.after(close);
  const box = await heaven.sandboxes.connect("s");
  assert.equal((await box.delete({ wait: false })).pending, true);
  await assert.rejects(box.delete({ requestId: "k" }), { status: 400, requestId: "k" });
  assert.equal((await box.destroy()).status.outcome, "destroyed");
  assert.deepEqual(seen.map(r => r.url.search), ["", "", "?wait_seconds=20", "?wait_seconds=20"]);
});

test("the delete hold counts against the timeout of the ticket read", async (t) => {
  const { heaven, seen, close } = await timedServer(t)((_, n) => {
    if (n === 1) return { json: running };
    if (n === 2) {
      t.mock.timers.tick(500);
      return { status: 202, json: queued };
    }
    return { json: closed };
  });
  t.after(close);
  const box = await heaven.sandboxes.connect("s");
  assert.equal((await box.delete({ timeoutMs: 3250 })).status.outcome, "destroyed");
  assert.deepEqual(seen.map(r => r.url.search), ["", "?wait_seconds=2", "?wait_seconds=1"]);
});
