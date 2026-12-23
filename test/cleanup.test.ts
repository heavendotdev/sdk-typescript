// Which sandbox a failed create, fork, withSandbox or runBatch may delete,
// and that whatever it leaves behind is named.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Heaven, HeavenError, type Sandbox, SandboxAborted, SandboxFailed, SandboxTimeout, type SandboxStartOptions } from "../src/index.ts";
import { clock, job, refusal, sandbox, serve, type Reply } from "./server.ts";

const MAKES: Record<string, (heaven: Heaven, options: SandboxStartOptions) => Promise<Sandbox>> = {
  create: (heaven, options) => heaven.sandboxes.create({ name: "web", ...options }),
  fork: async (heaven, options) => (await heaven.sandboxes.get("original")).fork({ name: "web", ...options }),
};

/** The change is answered with the first state, and each read of its run with the next. The last one stays. */
function lived(states: (string | Reply)[], on: { change?: () => void; read?: (n: number) => unknown; remove?: Reply } = {}) {
  let n = 0;
  const answer = (item: string | Reply): Reply => typeof item !== "string" || item === "drop" || item === "hang" ? item as Reply : sandbox(item);
  const server = serve(r => {
    if (r.url.pathname.endsWith("/original")) return sandbox("stopped", { sandbox: "original", run: "r0" });
    if (r.method === "DELETE") return on.remove ?? sandbox("deleted");
    if (r.method === "GET") {
      n++;
      on.read?.(n);
    } else {
      on.change?.();
    }
    return answer(states[Math.min(n, states.length - 1)]!);
  });
  return { ...server, deletes: () => server.paths().filter(p => p.startsWith("DELETE")).map(p => p.split("?")[0]) };
}

async function failure(call: Promise<unknown>): Promise<unknown> {
  return call.then(() => assert.fail("it did not fail"), (reason: unknown) => reason);
}

const REMOVED = ["DELETE /v2/sandboxes/s"];
const refused = refusal(403, "permission_missing");

test("a repeat with a key of the caller's own deletes nothing that ran, however it fails", async (t) => {
  clock(t);
  const kept = /Sandbox s was not deleted, because another program can use it by now\. It can still run and cost money\./;
  for (const [name, make] of Object.entries(MAKES)) {
    for (const state of ["running", "pausing", "paused", "stopping", "stopped", "deleting", "resting"]) {
      // It is in that state already, or gets there while it is waited for.
      for (const states of [[state], ["queued", state], ["starting", state]]) {
        const what = `${name}: ${states}`;
        const key = { idempotencyKey: "mine" };
        const waits = ["pausing", "stopping", "deleting"].includes(state);

        const slow = lived(states);
        if (waits) {
          const err = await failure(make(slow.heaven, { ...key, timeoutMs: 3000 }));
          assert(err instanceof SandboxTimeout && (err.handle as Sandbox).state === state, what);
          assert.match(err.message, kept);
        } else if (state !== "running") {
          const err = await failure(make(slow.heaven, key));
          assert(err instanceof SandboxFailed && err.state === state, what);
        }
        assert.deepEqual(slow.deletes(), [], `${what}, too slow`);

        if (waits) {
          const unreadable = lived([...states, refused]);
          const err = await failure(make(unreadable.heaven, key));
          assert(err instanceof HeavenError, what);
          assert.deepEqual([err.code, err.sandbox, err.run], ["permission_missing", "s", "r"], what);
          assert.match(err.message, kept);
          assert.deepEqual(unreadable.deletes(), [], `${what}, not readable`);
        }

        if (waits || states.length === 1) {
          // While it waits, or before the answer has come.
          const abort = new AbortController(), reason = new Error("enough");
          const stop = () => abort.abort(reason);
          const aborted = waits ? lived([...states, "hang"], { read: n => n === states.length && stop() }) : lived(states, { change: stop });
          const err = await failure(make(aborted.heaven, { ...key, signal: abort.signal }));
          assert(err instanceof SandboxAborted, `${what}: ${err}`);
          assert.deepEqual([err.name, err.sandbox, err.idempotencyKey, err.cause, err.outcomeUnknown], ["AbortError", "s", "mine", reason, undefined], what);
          assert.equal(err.handle?.state, state);
          assert.match(err.message, kept);
          assert.deepEqual(aborted.deletes(), [], `${what}, aborted`);
        }
      }
    }
  }
});

test("a first start that is still in the queue is deleted, with a key and without", async (t) => {
  clock(t);
  for (const [name, make] of Object.entries(MAKES)) {
    for (const states of [["queued"], ["starting"], ["queued", "starting"]]) {
      for (const key of [{}, { idempotencyKey: "mine" }]) {
        const slow = lived(states);
        const err = await failure(make(slow.heaven, { ...key, timeoutMs: 3000 }));
        assert(err instanceof SandboxTimeout, name);
        assert.match(err.message, /so it was deleted/);
        assert.deepEqual(slow.deletes(), REMOVED, `${name}: ${states}, too slow`);

        const unreadable = lived([...states, refused]);
        await assert.rejects(make(unreadable.heaven, key), { code: "permission_missing", run: "r" });
        assert.deepEqual(unreadable.deletes(), REMOVED, `${name}: ${states}, not readable`);

        const abort = new AbortController(), reason = new Error("enough");
        const aborted = lived([...states, "hang"], { read: n => n === states.length && abort.abort(reason) });
        assert.equal(await failure(make(aborted.heaven, { ...key, signal: abort.signal })), reason);
        assert.deepEqual(aborted.deletes(), REMOVED, `${name}: ${states}, aborted`);
      }
    }
  }
});

test("a sandbox that ran is still not deleted when it is back in the queue", async (t) => {
  clock(t);
  for (const make of Object.values(MAKES)) {
    const again = lived(["queued", "pausing", "queued"]);
    assert(await failure(make(again.heaven, { idempotencyKey: "mine", timeoutMs: 3000 })) instanceof SandboxTimeout);
    assert.deepEqual(again.deletes(), []);
  }
});

test("a repeat that is answered with another run or sandbox deletes nothing", async (t) => {
  clock(t);
  for (const make of Object.values(MAKES)) {
    for (const [state, other] of [["starting", { run: "r2" }], ["queued", { sandbox: "s2" }]] as const) {
      for (const states of [["queued", sandbox(state, other)], ["starting", sandbox(state, other), "queued"]]) {
        const slow = lived(states);
        assert(await failure(make(slow.heaven, { idempotencyKey: "mine", timeoutMs: 3000 })) instanceof SandboxTimeout);
        assert.deepEqual(slow.deletes(), [], JSON.stringify(other));
        // Without a key, it can only be what this call has made.
        const fresh = lived(states);
        assert(await failure(make(fresh.heaven, { timeoutMs: 3000 })) instanceof SandboxTimeout);
        assert.deepEqual(fresh.deletes(), REMOVED, JSON.stringify(other));
      }
    }
  }
});

test("getOrCreate deletes nothing, whatever state and key", async (t) => {
  clock(t);
  for (const state of ["queued", "starting", "pausing", "stopping", "deleting"]) {
    for (const key of [{}, { idempotencyKey: "mine" }]) {
      const { heaven, paths } = serve(r => r.method === "GET" && r.url.pathname.endsWith("/web") ? refusal(404, "not_found") : sandbox(state));
      assert(await failure(heaven.sandboxes.getOrCreate("web", { ...key, timeoutMs: 3000 })) instanceof SandboxTimeout);
      assert(!paths().some(p => p.startsWith("DELETE")), state);
    }
  }
});

test("a create or fork that Heaven never answered says so 10 seconds after the abort", async (t) => {
  clock(t);
  for (const [name, make] of Object.entries(MAKES)) {
    for (const answer of ["hang", "drop"] as const) {
      for (const key of [{}, { idempotencyKey: "mine" }]) {
        for (const wait of [true, false]) {
          const abort = new AbortController(), reason = new Error("enough");
          let began = 0;
          const silent = serve(r => {
            if (r.method === "GET") return sandbox("stopped", { sandbox: "original" });
            if (!abort.signal.aborted) began = performance.now(), abort.abort(reason);
            return answer;
          }, { maxRetries: 90 });
          const err = await failure(make(silent.heaven, { ...key, wait, signal: abort.signal }));
          assert(err instanceof SandboxAborted, `${name}, ${answer}: ${err}`);
          const sent = silent.seen.at(-1)!.headers.get("idempotency-key");
          assert.deepEqual([err.name, err.code, err.handle, err.outcomeUnknown, err.idempotencyKey, err.cause], ["AbortError", "aborted", undefined, true, sent, reason]);
          if (key.idempotencyKey) assert.equal(sent, "mine");
          assert.match(err.message, new RegExp(`idempotency key ${sent}`));
          if (answer === "hang") assert.equal(performance.now() - began, 10_000);
          assert(!silent.paths().some(p => p.startsWith("DELETE")));
        }
      }
    }
    // Before it asked for anything there is nothing to find out.
    const reason = new Error("too early"), early = lived(["running"]);
    assert.equal(await failure(make(early.heaven, { signal: AbortSignal.abort(reason) })), reason);
    assert(!early.paths().some(p => p.startsWith("POST")));
  }
});

test("a sandbox that withSandbox could not delete is named, with what had failed before", async (t) => {
  clock(t);
  const thrown = new Error("the callback's own");
  for (const [remove, cause] of [[refused, "permission_missing"], ["drop", "no_answer"], [{ json: {} }, "no_answer"]] as [Reply, string][]) {
    for (const original of [thrown, "text", undefined]) {
      const { heaven } = lived(["running"], { remove });
      const err = await failure(heaven.sandboxes.withSandbox({}, async () => { if (original !== undefined) throw original; return 1; }));
      assert(err instanceof HeavenError, String(err));
      assert.deepEqual([err.code, err.sandbox, err.run, (err.cause as HeavenError).code, err.suppressed], ["cleanup_failed", "s", "r", cause, original]);
      assert.match(err.message, /^Deleting sandbox s failed, so it can still run and cost money\. Delete it by that ID\./);
      if (original === thrown) assert.match(err.message, /the callback's own/);
    }
  }
  // A delete that Heaven accepted but that does not end.
  const stuck = lived(["running", "deleting"], { remove: sandbox("deleting") });
  const err = await failure(stuck.heaven.sandboxes.withSandbox(async () => 1));
  assert(err instanceof HeavenError && err.code === "cleanup_failed" && err.sandbox === "s" && err.cause instanceof SandboxTimeout);
  // It works, and the error is the callback's.
  const fine = lived(["running"]);
  assert.equal(await failure(fine.heaven.sandboxes.withSandbox({}, async () => { throw thrown; })), thrown);
  assert.deepEqual(fine.deletes(), REMOVED);
});

test("a new sandbox that did not start and could not be deleted keeps why it did not start", async (t) => {
  clock(t);
  for (const make of Object.values(MAKES)) {
    const slow = await failure(make(lived(["queued"], { remove: refused }).heaven, { timeoutMs: 3000 }));
    assert(slow instanceof HeavenError);
    assert.deepEqual([slow.code, slow.sandbox, slow.run, (slow.cause as HeavenError).code], ["cleanup_failed", "s", "r", "permission_missing"]);
    assert(slow.suppressed instanceof SandboxTimeout);
    const abort = new AbortController(), reason = new Error("enough");
    const aborted = lived(["queued", "hang"], { remove: refused, read: () => abort.abort(reason) });
    const err = await failure(make(aborted.heaven, { signal: abort.signal }));
    assert(err instanceof HeavenError && err.code === "cleanup_failed" && err.suppressed === reason);
  }
});

test("runBatch names every sandbox that it left behind, whichever command failed first", async (t) => {
  clock(t);
  /** One sandbox for each command. The command's text says what goes wrong. */
  const batch = (commands: string[], maxConcurrency = commands.length) => {
    let made = 0;
    const gate = new Set<string>();
    const doing = new Map<string, string>();
    const { heaven } = serve(async (r) => {
      if (r.url.pathname === "/v2/sandboxes") return sandbox("running", { sandbox: `s${made++}` });
      const id = r.url.pathname.split("/")[3]!;
      if (r.method === "DELETE") return doing.get(id)!.includes("stays") ? refused : sandbox("deleted", { sandbox: id });
      doing.set(id, r.json.command);
      gate.add(id);
      while (gate.size < maxConcurrency) await new Promise(resolve => setImmediate(resolve));
      return r.json.command.includes("fails") ? refusal(409, "sandbox_busy") : job("finished", { job: "j" });
    });
    return failure(heaven.sandboxes.runBatch(commands, { maxConcurrency }));
  };
  const named = (err: unknown): HeavenError => {
    assert(err instanceof HeavenError && err.code === "cleanup_failed", String(err));
    return err;
  };
  const alone = named(await batch(["stays"]));
  assert.deepEqual([alone.sandbox, alone.suppressed, (alone.cause as HeavenError).code], ["s0", undefined, "permission_missing"]);
  const both = named(await batch(["fails and stays"]));
  assert.deepEqual([both.sandbox, (both.suppressed as HeavenError).code], ["s0", "sandbox_busy"]);
  // The first command cleaned up, and the second one could not.
  const second = named(await batch(["fails", "stays"]));
  assert.deepEqual([second.sandbox, (second.suppressed as HeavenError).code], ["s1", "sandbox_busy"]);
  const two = named(await batch(["stays", "fails", "stays"]));
  assert.match(two.message, /sandbox s0 .*sandbox s2 /);
  assert.deepEqual([two.sandbox, (two.suppressed as HeavenError).code], ["s0", "sandbox_busy"]);
  assert.deepEqual((two.cause as AggregateError).errors.map((e: HeavenError) => e.sandbox), ["s0", "s2"]);
  // Nothing was left behind: the error is the command's.
  const clean = await batch(["fails", "works"]);
  assert(clean instanceof HeavenError && clean.code === "sandbox_busy");
});
