// A success that does not say what it made. Nothing that costs money may run
// with nobody able to find it, and nothing may be deleted on a guess.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HeavenError, SandboxFailed, type Sandboxes, type SandboxCreateOptions } from "../src/index.ts";
import { clock, job, refusal, sandbox, serve, type Reply, type Seen } from "./server.ts";

type Options = Pick<SandboxCreateOptions, "idempotencyKey" | "wait" | "signal" | "timeoutMs">;

/** The calls that make a sandbox, and where their POST goes. */
const MAKES: Record<string, (api: Sandboxes, options: Options) => Promise<unknown>> = {
  create: (api, options) => api.create({ name: "web", ...options }),
  getOrCreate: (api, options) => api.getOrCreate("web", options),
  fork: async (api, options) => (await api.get("original")).fork({ name: "web", ...options }),
};
const reads = (r: Seen): Reply => r.url.pathname.endsWith("/original") ? sandbox("stopped", { sandbox: "original", name: "original" }) : refusal(404, "not_found");
const whole = sandbox("running").json, command = job("finished").json;
const without = (item: object, name: string) => ({ json: { ...item, [name]: undefined } });
const having = (item: object, more: object) => ({ json: { ...item, ...more } });

async function failure(call: Promise<unknown>): Promise<HeavenError> {
  const err = await call.then(() => assert.fail("it did not fail"), (reason: unknown) => reason);
  assert(err instanceof HeavenError, String(err));
  return err;
}

test("a new sandbox that Heaven does not name is an unknown outcome with its key, and deletes nothing", async (t) => {
  clock(t);
  const answers: [Reply, string | undefined][] = [
    [{ json: {} }, undefined], [{ json: [] }, undefined], [without(whole, "sandbox"), undefined], ...[null, "", 7, "../other", "a b", {}].map((id): [Reply, undefined] => [having(whole, { sandbox: id }), undefined]),
    // It says which one, so the error does too.
    [without(whole, "state"), "s"], ...[null, "", 7].map((state): [Reply, string] => [having(whole, { state }), "s"]),
  ];
  for (const [name, make] of Object.entries(MAKES)) {
    for (const [answer, id] of answers) {
      for (const options of [{}, { idempotencyKey: "mine" }, { wait: false }, { idempotencyKey: "mine", wait: false }]) {
        const { heaven, seen } = serve(r => r.method === "GET" ? reads(r) : answer);
        const err = await failure(make(heaven.sandboxes, options));
        const [post, ...more] = seen.filter(r => r.method !== "GET");
        assert.deepEqual([err.code, err.outcomeUnknown, err.sandbox, more.length], ["no_answer", true, id, 0], `${name} ${JSON.stringify(answer)}`);
        assert.equal(err.idempotencyKey, post!.headers.get("idempotency-key"));
        if (options.idempotencyKey) assert.equal(err.idempotencyKey, "mine");
        assert.match(err.message, new RegExp(`Send it again with idempotency key ${err.idempotencyKey} to find out`));
      }
    }
  }
});

test("a start without a run to wait for is unknown, but its sandbox is known", async (t) => {
  clock(t);
  for (const [name, make] of Object.entries(MAKES)) {
    const { heaven, seen } = serve(r => r.method === "GET" ? reads(r) : sandbox("queued", { run: null }));
    const err = await failure(make(heaven.sandboxes, {}));
    assert.deepEqual([err.code, err.outcomeUnknown, err.sandbox, Boolean(err.idempotencyKey)], ["no_answer", true, "s", true], name);
    assert(!seen.some(r => r.method === "DELETE"));
    // Without a wait, its ID is all it takes.
    await make(heaven.sandboxes, { wait: false });
  }
});

test("sending it again with the key from the error finds what was made, once", async (t) => {
  clock(t);
  for (const [name, make] of Object.entries(MAKES)) {
    const made = new Map<string, object>();
    let first = true;
    const { heaven, seen } = serve(r => {
      if (r.method === "GET") return r.url.pathname.endsWith("/web") && made.size ? { json: [...made.values()][0] } : reads(r);
      const key = r.headers.get("idempotency-key")!;
      if (!made.has(key)) made.set(key, { ...whole, sandbox: `sb${made.size}` });
      const json = first ? {} : made.get(key);
      first = false;
      return { json };
    });
    const { idempotencyKey } = await failure(make(heaven.sandboxes, {}));
    const again = await make(heaven.sandboxes, { idempotencyKey }) as { id?: string; sandbox?: { id: string }; created?: boolean };
    assert.equal(again.id ?? again.sandbox?.id, "sb0", name);
    // By now the name leads to it.
    if (name === "getOrCreate") assert.equal(again.created, false);
    assert.equal(made.size, 1, name);
    assert(!seen.some(r => r.method === "DELETE"));
  }
});

test("a sandbox that is found but not named is neither taken nor created again", async () => {
  for (const found of [{ json: {} }, without(whole, "sandbox"), without(whole, "state"), without(whole, "name")]) {
    const { heaven, paths } = serve(() => found);
    const err = await failure(heaven.sandboxes.getOrCreate("web"));
    assert.deepEqual([err.code, err.outcomeUnknown, err.idempotencyKey], ["no_answer", undefined, undefined], JSON.stringify(found));
    assert.deepEqual(paths(), ["GET /v2/sandboxes/web"]);
  }
});

test("what is made can lose an answer while it is waited for, and is still known", async (t) => {
  clock(t);
  for (const lost of [{ json: {} }, without(whole, "state")]) {
    const waited = serve(r => r.method === "POST" ? sandbox("queued") : r.url.pathname.startsWith("/v2/runs/") ? lost : reads(r));
    const err = await failure(waited.heaven.sandboxes.getOrCreate("web"));
    assert.deepEqual([err.code, err.outcomeUnknown, err.sandbox, err.run], ["no_answer", undefined, "s", "r"]);
    assert.match(err.message, /Sandbox s was not deleted/);
    assert(!waited.seen.some(r => r.method === "DELETE"));
    // A new sandbox that only its caller knows is still deleted, by the ID that it has.
    const own = serve(r => r.method === "POST" ? sandbox("queued") : r.method === "DELETE" ? sandbox("deleted") : lost);
    assert.equal((await failure(own.heaven.sandboxes.create())).code, "no_answer");
    assert.equal(own.paths().at(-1), "DELETE /v2/sandboxes/s");
  }
});

test("a repeated create never deletes a sandbox that had a life since", async (t) => {
  clock(t);
  for (const [now, then] of [["pausing", "paused"], ["stopping", "stopped"]] as const) {
    for (const make of [MAKES.create!, MAKES.fork!]) {
      const ends = serve(r => r.method === "POST" ? sandbox(now) : r.url.pathname.startsWith("/v2/runs/") ? sandbox(then) : reads(r));
      const err = await make(ends.heaven.sandboxes, { idempotencyKey: "mine" }).catch((e: unknown) => e);
      assert(err instanceof SandboxFailed && err.state === then);
      const stays = serve(r => r.method === "POST" || r.url.pathname.startsWith("/v2/runs/") ? sandbox(now) : reads(r));
      await assert.rejects(make(stays.heaven.sandboxes, { idempotencyKey: "mine", timeoutMs: 1000 }), { name: "SandboxTimeout" });
      assert(![...ends.seen, ...stays.seen].some(r => r.method === "DELETE"), now);
    }
  }
});

test("a command that Heaven does not name is found by its key", async (t) => {
  clock(t);
  const answers: [Reply, string | undefined][] = [
    [{ json: {} }, undefined], [{ json: [] }, undefined], [without(command, "job"), undefined], ...["", 7, "../j"].map((id): [Reply, undefined] => [having(command, { job: id }), undefined]),
    [without(command, "state"), "j"], [having(command, { state: "" }), "j"],
  ];
  for (const [answer, id] of answers) {
    for (const how of [{}, { wait: false }, { onStdout: () => {} }, { stdinOpen: true, wait: false }]) {
      for (const key of [{}, { idempotencyKey: "mine" }]) {
        const { heaven, seen } = serve(r => r.method === "GET" ? sandbox("running") : answer);
        const err = await failure((await heaven.sandboxes.get("s")).exec("make", { ...how, ...key }));
        const sent = seen[1]!.headers.get("idempotency-key");
        assert.deepEqual([err.code, err.outcomeUnknown, err.idempotencyKey, err.job, seen.length], ["no_answer", true, sent, id ?? sent, 2], JSON.stringify(answer));
        if (key.idempotencyKey) assert.equal(sent, "mine");
      }
    }
  }

  const ran = new Set<string>();
  let first = true;
  const { heaven } = serve(r => {
    const id = r.method === "POST" ? r.headers.get("idempotency-key")! : r.url.pathname.split("/").at(-1)!;
    if (r.url.pathname === "/v2/sandboxes/s") return sandbox("running");
    if (r.method === "POST") ran.add(id);
    const json = first ? {} : { ...command, job: id };
    first = false;
    return ran.has(id) ? { json } : refusal(404, "not_found");
  });
  const box = await heaven.sandboxes.get("s");
  const err = await failure(box.exec("make"));
  assert.equal((await box.result(err.job!)).exitCode, 0);
  assert.equal((await box.exec("make", { idempotencyKey: err.idempotencyKey })).id, err.job);
  assert.equal(ran.size, 1);
});

test("a command that runs keeps its ID when a later answer does not name it", async (t) => {
  clock(t);
  for (const lost of [{ json: {} }, without(command, "job"), without(command, "state")]) {
    const { heaven } = serve(r => r.url.pathname === "/v2/sandboxes/s" ? sandbox("running") : r.url.pathname.endsWith("/exec") ? job("running") : lost);
    const box = await heaven.sandboxes.get("s");
    const started = await box.exec("make", { wait: false });
    for (const [name, call, unknown] of [
      ["exec", () => box.exec("make"), undefined], ["exec with onStdout", () => box.exec("make", { onStdout: () => {} }), undefined],
      ["wait", () => started.wait(), undefined], ["stream", () => started.stream().next(), undefined], ["cancel", () => started.cancel(), true],
      ["result", () => box.result("j"), undefined], ["logs", () => box.logs("j"), undefined], ["job", () => heaven.sandboxes.job({ sandbox: "s", job: "j" }), undefined],
    ] as [string, () => Promise<unknown>, true | undefined][]) {
      const err = await failure(call());
      assert.deepEqual([err.code, err.job, err.outcomeUnknown], ["no_answer", "j", unknown], name);
    }
  }
});

test("an answer with only an identity and a state is enough", async () => {
  const { heaven } = serve(r => ({ json: r.url.pathname.endsWith("/exec") ? { job: "j", state: "finished", exit_code: 3 } : { sandbox: "s", name: "web", state: "running" } }));
  const box = await heaven.sandboxes.create();
  assert.deepEqual([box.id, box.state, box.run], ["s", "running", undefined]);
  assert.equal((await heaven.sandboxes.getOrCreate("web")).created, false);
  const ran = await box.exec("make");
  assert.deepEqual([ran.id, ran.exitCode, ran.stdout], ["j", 3, ""]);
  // A state that this version does not know is one too.
  const newer = serve(() => sandbox("resting"));
  assert.equal((await newer.heaven.sandboxes.get("s")).state, "resting");
});

test("an abort does not hide that an answer did not name what it made", async (t) => {
  clock(t);
  const { heaven, seen } = serve(async (r) => {
    if (r.method === "GET") return reads(r);
    abort.abort();
    return { json: {} };
  });
  let abort!: AbortController;
  for (const make of Object.values(MAKES)) {
    abort = new AbortController();
    seen.length = 0;
    const err = await failure(make(heaven.sandboxes, { signal: abort.signal }));
    assert.deepEqual([err.code, err.outcomeUnknown], ["no_answer", true]);
    assert.equal(err.idempotencyKey, seen.at(-1)!.headers.get("idempotency-key"));
    assert(!seen.some(r => r.method === "DELETE"));
  }
});
