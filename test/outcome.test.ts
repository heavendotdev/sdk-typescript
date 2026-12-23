// What an error says about a change that may have been made although the
// call failed, and that it never says so without a reason.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { HeavenError, type ChangeOptions, type Sandbox, type SandboxJob, SandboxAborted } from "../src/index.ts";
import { clock, job, refusal, sandbox, serve, type Reply, type Seen } from "./server.ts";

const unavailable = refusal(503, "unavailable", { retry_after_seconds: 2, idempotency_key: "as Heaven says it" });
const crowded = refusal(429, "too_many_requests", { retry_after_seconds: 1 });

/** Changes of every kind, and reads, of which some are a POST. */
const CHANGES: Record<string, (box: Sandbox, key: ChangeOptions) => Promise<unknown>> = {
  exec: (box, key) => box.exec("make", key),
  stop: (box, key) => box.stop(key),
  fork: (box, key) => box.fork(key),
  update: (box, key) => box.update({ stopAfterSeconds: 60 }, key),
  delete: (box, key) => box.delete(key),
  writeFile: (box, key) => box.writeFile("a", "x", key),
  "fs.write": (box, key) => box.fs.write("a", "x", key),
  preview: (box, key) => box.preview(3000, key),
  "fs.rename": (box, key) => box.fs.rename("a", "b", key),
  "fs.edit": (box, key) => box.fs.edit("a", { oldText: "x", newText: "" }, key),
};
const READS: Record<string, (box: Sandbox, job: SandboxJob) => Promise<unknown>> = {
  storage: box => box.storage(),
  previews: box => box.previews(),
  readFile: box => box.readFile("a"),
  result: box => box.result("j"),
  "jobs.get": box => box.jobs.get("j"),
  "jobs.list": box => box.jobs.list().next(),
  "fs.read": box => box.fs.read("a"),
  "fs.list": box => box.fs.list("a"),
  "fs.search": box => box.fs.search("a", "x"),
  "fs.stat": box => box.fs.stat("a"),
  "fs.exists": box => box.fs.exists("a"),
  stdinStatus: (_, job) => job.stdinStatus(),
  "a step of a download": box => box.transfer({ id: "i", direction: "download", step: "chunk", path: "a", offset: 0 }, "r"),
  "the status of a transfer": box => box.transfer({ id: "i", direction: "upload", step: "status", path: "a" }, "r"),
};

/** Make the call with handles that were read before, and get its error. The last answer repeats. */
async function failed(call: (box: Sandbox, job: SandboxJob) => Promise<unknown>, answers: Reply[], options: { maxRetries?: number } = {}) {
  let ready = false;
  let n = 0;
  const { heaven, seen } = serve(r => ready ? answers[Math.min(n++, answers.length - 1)]! : r.url.pathname.includes("/jobs/") ? job("running") : sandbox("stopped"), options);
  const box = await heaven.sandboxes.get("s"), command = await box.result("j");
  ready = true;
  const err = await call(box, command).then(() => assert.fail("it did not fail"), (reason: unknown) => reason);
  assert(err instanceof HeavenError, String(err));
  const sent = seen.slice(2);
  const keys = new Set(sent.map(r => r.headers.get("idempotency-key")));
  return { err, sent, keys };
}

/** The error of a change that may have been made says so, and has what it takes to ask again. */
function doubtful(name: string, { err, sent, keys }: { err: HeavenError; sent: Seen[]; keys: Set<string | null> }, expected: object, key?: string) {
  assert.deepEqual({ code: err.code, status: err.status, attempts: err.attempts, outcomeUnknown: err.outcomeUnknown }, { ...expected, outcomeUnknown: true }, name);
  assert.equal(sent.length, err.attempts, name);
  assert.deepEqual([...keys], [err.idempotencyKey], `${name} has the key that it was sent with`);
  if (key) assert.equal(err.idempotencyKey, key, name);
  assert.equal(err.job, name === "exec" ? err.idempotencyKey : undefined, name);
}

test("a change that Heaven answers with 503 to the end may have been made", async (t) => {
  clock(t);
  for (const [name, call] of Object.entries(CHANGES)) {
    for (const key of ["mine", undefined]) {
      const options = key ? { idempotencyKey: key } : {};
      doubtful(name, await failed(box => call(box, options), [unavailable]), { code: "unavailable", status: 503, attempts: 4 }, key);
    }
    // Also when it is not worth another try, or none is allowed.
    doubtful(name, await failed(box => call(box, {}), [unavailable], { maxRetries: 0 }), { code: "unavailable", status: 503, attempts: 1 });
    doubtful(name, await failed(box => call(box, {}), [refusal(503, "unavailable")]), { code: "unavailable", status: 503, attempts: 1 });
    doubtful(name, await failed(box => call(box, {}), [refusal(503, "unavailable", { retry_after_seconds: 61 })]), { code: "unavailable", status: 503, attempts: 1 });
  }
});

test("a later refusal keeps its own code, and does not settle an earlier answer that was lost", async (t) => {
  clock(t);
  const lost: Record<string, Reply> = {
    "a lost answer": "drop", "a 503": unavailable, "a proxy's page": { status: 502, text: "<html>" },
    "an answer that was cut short": { status: 200, text: '{"sandbox":' }, "an answer that is no object": { status: 200, json: "ok" },
  };
  for (const [name, call] of Object.entries(CHANGES)) {
    for (const first of Object.values(lost)) {
      const key = { idempotencyKey: "mine" };
      doubtful(name, await failed(box => call(box, key), [first, crowded]), { code: "too_many_requests", status: 429, attempts: 4 }, "mine");
      doubtful(name, await failed(box => call(box, key), [first, refusal(409, "wrong_state", { state: "paused" })]), { code: "wrong_state", status: 409, attempts: 2 }, "mine");
      doubtful(name, await failed(box => call(box, key), [crowded, first, crowded, refusal(402, "insufficient_credit")]), { code: "insufficient_credit", status: 402, attempts: 4 }, "mine");
    }
  }
  const { err } = await failed(box => box.stop(), ["drop", refusal(402, "insufficient_credit", { missing_micros: 7 })]);
  assert.deepEqual([err.missingMicros, err.message], [7, "Refused with insufficient_credit."]);
});

test("a change that Heaven only refused was not made", async (t) => {
  clock(t);
  for (const [name, call] of Object.entries(CHANGES)) {
    for (const [answer, attempts] of [[crowded, 4], [refusal(409, "sandbox_busy", { retry_after_seconds: 1 }), 4], [refusal(409, "changed"), 1], [refusal(403, "permission_missing"), 1], [refusal(429, "too_many_sandboxes"), 1]] as const) {
      const { err, sent } = await failed(box => call(box, { idempotencyKey: "mine" }), [answer]);
      assert.deepEqual([err.outcomeUnknown, err.job, err.idempotencyKey, err.attempts, sent.length], [undefined, undefined, "mine", attempts, attempts], name);
    }
  }
});

test("a read, also one that is a POST, never leaves a doubt", async (t) => {
  clock(t);
  for (const [name, call] of Object.entries(READS)) {
    for (const answers of [["drop"], [unavailable], ["drop", crowded], [unavailable, refusal(409, "sandbox_busy")], [{ status: 403, text: "<html>" }], [refusal(409, "outcome_unknown")]] as Reply[][]) {
      const { err } = await failed(call, answers);
      assert.equal(err.outcomeUnknown, undefined, `${name}: ${err.code}`);
      assert.equal(err.idempotencyKey, undefined, name);
      assert.doesNotMatch(err.message, /may or may not have been made/, name);
    }
  }
});

test("what is refused before it is sent leaves no doubt", async () => {
  const { heaven, seen } = serve(() => "drop");
  for (const call of [
    () => heaven.sandboxes.get("../x"),
    async () => heaven.sandboxes.deleteSnapshot("a b"),
    () => heaven.request({ method: "POST", path: "//elsewhere" }),
  ]) {
    await assert.rejects(call(), (err: unknown) => err instanceof HeavenError && err.code === "invalid_request" && err.outcomeUnknown === undefined);
  }
  assert.equal(seen.length, 0);
  const { err, sent } = await failed(box => box.exec("make", { idempotencyKey: "a b" }), ["drop"]);
  assert.deepEqual([err.code, err.outcomeUnknown, err.job, sent.length], ["invalid_request", undefined, undefined, 0]);
});

test("a change that the sandbox did not confirm is one to look at, not to send again", async () => {
  doubtful("fs.edit", await failed(box => CHANGES["fs.edit"]!(box, { idempotencyKey: "mine" }), [refusal(409, "outcome_unknown")]), { code: "outcome_unknown", status: 409, attempts: 1 }, "mine");
});

test("a file change keeps its key when Heaven's answer is not usable", async (t) => {
  clock(t);
  const changes: Record<string, (box: Sandbox, key: ChangeOptions) => Promise<unknown>> = {
    mkdir: (box, key) => box.fs.mkdir("a", key), remove: (box, key) => box.fs.remove("a", key),
    rename: (box, key) => box.fs.rename("a", "b", key), edit: (box, key) => box.fs.edit("a", { oldText: "x", newText: "y" }, key),
  };
  for (const [name, call] of Object.entries(changes)) {
    for (const answer of [{ json: {} }, { json: [] }, { json: null }, { text: "<html>" }, ...(name === "edit" ? [{ json: { sandbox: "s" } }] : [])] as Reply[]) {
      for (const key of ["mine", undefined]) {
        const { err, keys } = await failed(box => call(box, key ? { idempotencyKey: key } : {}), [answer]);
        assert.deepEqual([err.code, err.outcomeUnknown], ["no_answer", true], name);
        assert.deepEqual([...keys], [err.idempotencyKey], name);
        if (key) assert.equal(err.idempotencyKey, key);
        assert.match(err.message, new RegExp(`Send it again with idempotency key ${err.idempotencyKey} to find out`));
      }
    }
  }
});

test("a command whose start is in doubt is found by the ID in the error, or by sending it again", async (t) => {
  clock(t);
  const started = new Map<string, number>();
  let down = true;
  const { heaven } = serve(r => {
    if (r.url.pathname === "/v2/sandboxes/s") return sandbox("running");
    const id = r.headers.get("idempotency-key") ?? r.url.pathname.split("/").at(-1)!;
    // Heaven starts it, and is gone before it can say so.
    if (r.method === "POST") started.set(id, (started.get(id) ?? 0) || 1);
    if (down) return unavailable;
    return started.has(id) ? { json: { ...job("finished", { exit_code: 0 }).json, job: id } } : refusal(404, "not_found");
  });
  const box = await heaven.sandboxes.get("s");
  const err = await box.exec("make").catch((e: unknown) => e);
  assert(err instanceof HeavenError && err.outcomeUnknown && err.job);
  down = false;
  assert.equal((await box.result(err.job)).exitCode, 0);
  assert.equal((await box.exec("make", { idempotencyKey: err.idempotencyKey })).id, err.job);
  assert.equal(started.size, 1);
});

test("a snapshot that was in doubt stays so while its save is copied", async (t) => {
  clock(t);
  const uploading = refusal(409, "snapshot_uploading", { retry_after_seconds: 1 });
  const rounds = [...Array(4).fill(uploading), refusal(409, "snapshot_unavailable")];
  const doubt = await failed(box => box.snapshot("base", { idempotencyKey: "mine" }), ["drop", ...rounds]);
  // The lost answer was in the first round, and the refusal is in the second.
  assert.deepEqual([doubt.err.code, doubt.err.attempts, doubt.sent.length, doubt.err.outcomeUnknown], ["snapshot_unavailable", 2, 6, true]);
  assert.deepEqual([...doubt.keys], ["mine"]);
  const clear = await failed(box => box.snapshot("base"), rounds);
  assert.deepEqual([clear.err.code, clear.err.outcomeUnknown], ["snapshot_unavailable", undefined]);
});

test("input that may have arrived says so, and where to write it again", async (t) => {
  clock(t);
  for (const [answers, code] of [[["drop", refusal(409, "sandbox_busy")], "sandbox_busy"], [[refusal(503, "unavailable")], "unavailable"], [[{ json: {} }], "no_answer"]] as [Reply[], string][]) {
    const { err } = await failed((_, command) => command.writeStdin("x", { offset: 3 }), answers);
    assert.deepEqual([err.code, err.outcomeUnknown, err.offset, err.job], [code, true, 3, "j"]);
  }
  const { err } = await failed((_, command) => command.writeStdin("x", { offset: 3 }), [refusal(403, "permission_missing")]);
  assert.deepEqual([err.outcomeUnknown, err.offset], [undefined, 3]);
});

test("only the commit of an upload can leave a copy in doubt", { skip: process.platform === "win32" }, async (t) => {
  clock(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "heaven-outcome-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "a"), "content");
  for (const [direction, at, unknown] of [["upload", "commit", true], ["upload", "chunk", undefined], ["upload", "start", undefined], ["download", "commit", undefined], ["download", "chunk", undefined]] as const) {
    let lost = 0;
    const { heaven } = serve(r => {
      if (r.method === "GET") return sandbox("running");
      const { step } = r.json.transfer;
      if (step === at) return lost++ ? refusal(409, "file_refused") : "drop";
      return { json: { run: "r", size: 1, offset: 0, files: 1, data: step === "chunk" ? "AA==" : undefined } };
    });
    const box = await heaven.sandboxes.get("s");
    const copy = direction === "upload" ? box.upload(path.join(dir, "a"), "a") : box.download("a", path.join(dir, "b"));
    await assert.rejects(copy, (err: unknown) => {
      assert(err instanceof HeavenError);
      assert.deepEqual([err.code, err.outcomeUnknown], ["file_refused", unknown], `${direction}, ${at}`);
      return true;
    });
    assert(lost >= 2);
  }
});

test("an abort still throws the signal's own reason, and sends nothing more", async (t) => {
  clock(t);
  for (const answer of [unavailable, "drop"] as Reply[]) {
    const abort = new AbortController(), reason = new Error("enough");
    const { heaven, seen } = serve(r => r.method === "GET" ? sandbox("running") : (setImmediate(() => abort.abort(reason)), answer));
    const box = await heaven.sandboxes.get("s");
    // The wait for the next try ends at once. The clock would go on by itself.
    t.mock.method(globalThis, "setTimeout", () => 0, { times: 1 });
    await assert.rejects(box.exec("make", { signal: abort.signal }), (err: unknown) => err === reason);
    assert.equal(seen.length, 2);
  }
  // Also during the last try, after which there is no wait.
  const last = new AbortController(), why = new Error("now");
  const once = serve(() => (setImmediate(() => last.abort(why)), "hang"), { maxRetries: 0 });
  await assert.rejects(once.heaven.sandboxes.create({ signal: last.signal, wait: false }), (err: unknown) => err instanceof SandboxAborted && err.cause === why);
  await assert.rejects(once.heaven.request({ method: "POST", path: "/v2/x", signal: last.signal }), (err: unknown) => err === why);

  // getOrCreate has an error of its own, which can say it.
  const abort = new AbortController();
  const { heaven } = serve(r => r.method === "GET" ? refusal(404, "not_found") : (abort.abort(), "hang"));
  await assert.rejects(heaven.sandboxes.getOrCreate("web", { signal: abort.signal }), (err: unknown) =>
    err instanceof SandboxAborted && err.name === "AbortError" && err.handle === undefined && err.outcomeUnknown === true && Boolean(err.idempotencyKey));
});

test("Heaven can say that an earlier request was sent on, also when it refuses this one", async (t) => {
  clock(t);
  const upload = async (more: Record<string, unknown>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "heaven-outcome-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, "a"), "content");
    const { heaven } = serve(r => r.method === "GET" ? sandbox("running") : r.json.transfer.step === "commit" ? refusal(409, "wrong_state", more) : { json: { run: "r", size: 1, offset: 0 } });
    return (await heaven.sandboxes.get("s")).upload(path.join(dir, "a"), "a").then(() => assert.fail("it did not fail"), (err: HeavenError) => err);
  };
  for (const [name, call] of Object.entries(CHANGES)) {
    for (const key of ["mine", undefined]) {
      const options = key ? { idempotencyKey: key } : {};
      // A repeat of what an earlier program sent is refused at once.
      const sent = await failed(box => call(box, options), [refusal(409, "wrong_state", { state: "stopped", outcome_unknown: true })]);
      doubtful(name, sent, { code: "wrong_state", status: 409, attempts: 1 }, key);
      assert.deepEqual([sent.err.state, sent.err.details], ["stopped", undefined]);
      // What it says of an earlier try holds for the later ones.
      doubtful(name, await failed(box => call(box, options), [refusal(429, "too_many_requests", { retry_after_seconds: 1, outcome_unknown: true }), refusal(403, "forbidden")]),
        { code: "forbidden", status: 403, attempts: 2 }, key);
    }
    for (const value of [false, undefined, null, "true", 1, {}, [true]]) {
      const { err } = await failed(box => call(box, {}), [refusal(409, "wrong_state", { outcome_unknown: value })]);
      assert.deepEqual([err.code, err.outcomeUnknown, err.job], ["wrong_state", undefined, undefined], `${name}, ${JSON.stringify(value)}`);
    }
    // It does not take back what the SDK saw itself.
    doubtful(name, await failed(box => call(box, {}), ["drop", refusal(409, "wrong_state", { outcome_unknown: false })]), { code: "wrong_state", status: 409, attempts: 2 });
  }
  for (const [name, call] of Object.entries(READS)) {
    const { err } = await failed(call, [refusal(409, "wrong_state", { outcome_unknown: true })]);
    assert.deepEqual([err.code, err.outcomeUnknown], ["wrong_state", undefined], name);
  }
  assert.equal((await upload({ outcome_unknown: true })).outcomeUnknown, true);
  assert.equal((await upload({})).outcomeUnknown, undefined);
});
