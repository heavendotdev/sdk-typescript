import assert from "node:assert/strict";
import { test } from "node:test";
import { type Sandbox, type Sandboxes, SandboxFailed, type SandboxJob, SandboxTimeout } from "../src/index.ts";
import { clock, job, refusal, sandbox, serve, type Reply } from "./server.ts";

/** Answers in order. */
function script(...replies: Reply[]) {
  return serve(() => replies.shift() ?? refusal(500, "not_scripted"));
}

test("create sends what was set, waits for its own run and returns the running sandbox", async (t) => {
  clock(t);
  const { heaven, seen, paths } = script(sandbox("queued", { run: "r1" }), sandbox("starting", { run: "r1" }), sandbox("running", { run: "r1" }));
  const box = await heaven.sandboxes.create({
    name: "web", size: "small", stopAfterSeconds: 60, idleTimeoutSeconds: 0, labels: { team: "web" }, budgetMicros: 5, outbound: "off", idempotencyKey: "k",
  });
  assert.equal(box.state, "running");
  assert.equal(box.createdAt, "2026-12-21T17:20:04Z");
  assert.deepEqual(seen[0]!.json, {
    name: "web", size: "small", stop_after_seconds: 60, idle_timeout_seconds: 0, labels: { team: "web" }, budget_micros: 5, outbound: "off",
  });
  assert.equal(seen[0]!.headers.get("idempotency-key"), "k");
  assert.deepEqual(paths(), ["POST /v2/sandboxes", "GET /v2/runs/r1?wait_seconds=20", "GET /v2/runs/r1?wait_seconds=20"]);
  assert.deepEqual(seen.map(r => r.at), [0, 0, 250]);
});

test("a sandbox that does not start is deleted, whatever ends the wait", async (t) => {
  clock(t);
  const abort = new AbortController();
  const failures: [string, Reply | (() => Reply), object][] = [
    ["time", sandbox("queued", { reason: { code: "waiting_for_capacity", message: "Heaven has no room." } }), { name: "SandboxTimeout", message: /so it was deleted.*Heaven has no room\.$/ }],
    ["a refused read", refusal(403, "permission_missing"), { code: "permission_missing", run: "r" }],
    ["an abort", () => (abort.abort(), "hang"), { name: "AbortError" }],
  ];
  const early = new AbortController();
  const { heaven, paths } = serve(r => (early.abort(), sandbox(r.method === "DELETE" ? "deleted" : "running")));
  await assert.rejects(heaven.sandboxes.create({ signal: early.signal }), { name: "AbortError" });
  assert.deepEqual(paths(), ["POST /v2/sandboxes", "DELETE /v2/sandboxes/s"]);
  const hung = new AbortController();
  const began = performance.now();
  await assert.rejects(serve(() => (hung.abort(), "hang")).heaven.sandboxes.create({ signal: hung.signal }), { name: "AbortError" });
  assert.equal(performance.now() - began, 10_000);
  for (const [why, read, expected] of failures) {
    const { heaven, paths } = serve(r => {
      if (r.method === "GET") return typeof read === "function" ? read() : read;
      return sandbox(r.method === "DELETE" ? "deleted" : "queued");
    });
    const options = why === "an abort" ? { signal: abort.signal } : { timeoutMs: 3000 };
    await assert.rejects(heaven.sandboxes.withSandbox(options, async () => assert.fail("it never ran")), expected, why);
    assert.equal(paths().at(-1), "DELETE /v2/sandboxes/s", why);
  }

  const stuck = serve(r => r.method === "DELETE" ? refusal(403, "permission_missing") : sandbox("queued"));
  await assert.rejects(stuck.heaven.sandboxes.create({ timeoutMs: 1000 }), { code: "cleanup_failed", message: /^Sandbox s did not start, and deleting it failed/ });
});

test("create deletes nothing that can hold work or that is already gone", async () => {
  // A repeated request answers what became of the first one.
  const again = script(sandbox("stopped", { reason: { code: "idle", message: "Nothing used it." } }));
  await assert.rejects(again.heaven.sandboxes.create({ idempotencyKey: "k" }), { code: "sandbox_failed", state: "stopped", message: "Sandbox s is stopped, not running. Nothing used it." });
  assert.equal(again.seen.length, 1);

  const failed = script(sandbox("queued"), sandbox("failed"));
  await assert.rejects(failed.heaven.sandboxes.create(), { code: "sandbox_failed", state: "failed" });
  assert.equal(failed.seen.length, 2);

  const detached = script(sandbox("queued"));
  assert.equal((await detached.heaven.sandboxes.create({ wait: false })).state, "queued");
  assert.equal(detached.seen.length, 1);
});

test("each change ends in its own state, or says why not", async () => {
  const changes: [string, string, (box: Sandbox) => Promise<Sandbox>, object?][] = [
    ["start", "running", box => box.start({ stopAfterSeconds: 60, discardMemory: true }), { stop_after_seconds: 60, discard_memory: true }],
    ["stop", "stopped", box => box.stop(), {}],
    ["pause", "paused", box => box.pause(), {}],
    ["resume", "running", box => box.resume({ idleTimeoutSeconds: 0 }), { idle_timeout_seconds: 0 }],
    ["fork", "running", box => box.fork({ name: "copy" }), { name: "copy", source_run: "r" }],
  ];
  for (const [action, goal, change, body] of changes) {
    const { heaven, seen, paths } = script(sandbox("stopped"), sandbox(goal),
      sandbox("failed", { reason: { code: "start_failed", message: "Heaven could not start it." } }));
    const box = await heaven.sandboxes.get("s");
    assert.equal((await change(box)).state, goal);
    assert.equal(paths()[1], `POST /v2/sandboxes/s/${action}`);
    assert.deepEqual(seen[1]!.json, body);
    await assert.rejects(change(box), (err: unknown) => {
      assert(err instanceof SandboxFailed);
      assert.equal(err.message, `Sandbox s is failed, not ${goal}. Heaven could not start it.`);
      assert.equal(err.handle.reason?.code, "start_failed");
      return true;
    });
  }
  const gone = script(sandbox("failed"), sandbox("failed"));
  assert.equal((await (await gone.heaven.sandboxes.get("s")).delete()).state, "failed");
});

test("a wait that timed out goes on from its handle", async (t) => {
  clock(t);
  const { heaven, paths } = script(sandbox("running"), sandbox("stopping"), sandbox("stopped"));
  const err = await (await heaven.sandboxes.get("s")).stop({ timeoutMs: 0 }).catch((e: unknown) => e);
  assert(err instanceof SandboxTimeout);
  assert.equal((await err.handle.wait()).state, "stopped");
  assert.deepEqual(paths().slice(1), ["POST /v2/sandboxes/s/stop", "GET /v2/runs/r?wait_seconds=20"]);
});

test("a wait for a sandbox without a run reads it by its ID, and once it has a run only that", async (t) => {
  clock(t);
  const lookups: Record<string, (api: Sandboxes) => Promise<Sandbox>> = {
    list: async api => (await api.list({ state: "queued" }))[0]!,
    get: api => api.get("web"),
    getOrCreate: async api => (await api.getOrCreate("web")).sandbox,
  };
  const queued = sandbox("queued", { run: null });
  for (const [name, look] of Object.entries(lookups)) {
    const found: Reply = name === "list" ? { json: { sandboxes: [queued.json], next_cursor: null } } : queued;
    // The name can be another sandbox's by now, and the sandbox can get another run. Neither is what was waited for.
    const byId: Reply[] = [queued, queued, sandbox("starting", { run: "r1" }), sandbox("running", { run: "r2" })];
    const byRun: Reply[] = [sandbox("starting", { run: "r1" }), sandbox("running", { run: "r1" })];
    const { heaven, seen, paths } = serve((r, n) => n === 1 ? found :
      (r.url.pathname === "/v2/sandboxes/s" ? byId.shift() : r.url.pathname === "/v2/runs/r1" ? byRun.shift() : undefined) ?? refusal(404, "not_found"));
    const box = await look(heaven.sandboxes);
    assert.deepEqual([box.state, box.run], ["queued", undefined], name);
    const running = await box.wait();
    assert.deepEqual([running.id, running.state, running.run], ["s", "running", "r1"], name);
    const id = "GET /v2/sandboxes/s?wait_seconds=20", run = "GET /v2/runs/r1?wait_seconds=20";
    assert.deepEqual(paths().slice(1), [id, id, id, run, run], name);
    // Heaven answered at once here, and is still not asked more than every 250 milliseconds.
    for (let i = 2; i < seen.length; i++) assert(seen[i]!.at - seen[i - 1]!.at >= 250, `${name}, ${i}`);
  }
});

test("a wait for a sandbox without a run ends in time, on an abort and on a refusal, and changes nothing", async (t) => {
  clock(t);
  const queued = sandbox("queued", { run: null });
  const waiting = async (answer: (n: number) => Reply) => {
    const server = serve((_, n) => n === 1 ? queued : answer(n - 1));
    return { ...server, box: await server.heaven.sandboxes.get("web") };
  };
  const slow = await waiting(() => queued);
  const err = await slow.box.wait({ timeoutMs: 3000 }).catch((e: unknown) => e);
  assert(err instanceof SandboxTimeout);
  assert.deepEqual([(err.handle as Sandbox).id, err.handle.state, (err.handle as Sandbox).run], ["s", "queued", undefined]);
  assert(slow.seen.at(-1)!.at - slow.seen[0]!.at <= 3000);
  assert.deepEqual(new Set(slow.paths().slice(1)), new Set(["GET /v2/sandboxes/s?wait_seconds=2", "GET /v2/sandboxes/s?wait_seconds=1", "GET /v2/sandboxes/s"]));

  // It outlasts a lost connection for longer than a single request would.
  const lost = await waiting(n => n < 8 ? "drop" : sandbox("running"));
  assert.equal((await lost.box.wait()).run, "r");

  const abort = new AbortController(), reason = new Error("enough");
  const held = await waiting(() => (setImmediate(() => abort.abort(reason)), "hang"));
  await assert.rejects(held.box.wait({ signal: abort.signal }), (e: unknown) => e === reason);
  assert.equal(held.seen.length, 2);

  for (const [status, code] of [[404, "not_found"], [403, "permission_missing"]] as const) {
    const refused = await waiting(n => n === 1 ? queued : refusal(status, code));
    await assert.rejects(refused.box.wait(), { name: "HeavenError", code, status, sandbox: "s" });
    assert.equal(refused.seen.length, 3);
    assert(refused.seen.every(r => r.method === "GET"));
  }
});

test("exec waits for as long as the command runs, without running it twice", async (t) => {
  const tick = clock(t);
  let runs = 0;
  const { heaven, seen } = serve((r, n) => {
    if (r.method === "GET" && r.url.pathname === "/v2/sandboxes/s") return sandbox("running");
    if (r.method === "POST" && !runs++) return "drop";
    tick(20_000); // held for as long as it was asked to
    return r.method === "POST" ? job("running") : job(n < 40 ? "running" : "finished", { exit_code: n < 40 ? null : 7, stdout: "out\n", stderr: "err\n" });
  });
  const result = await (await heaven.sandboxes.get("s")).exec("make", { idempotencyKey: "j" });
  assert(performance.now() > 700_000, "it gave up early");
  assert.deepEqual([result.id, result.state, result.exitCode, result.stdout, result.stderr], ["j", "finished", 7, "out\n", "err\n"]);
  assert.deepEqual(seen.slice(1, 3).map(r => [r.url.pathname, r.json, r.headers.get("idempotency-key")]),
    Array(2).fill(["/v2/sandboxes/s/exec", { command: "make", wait_seconds: 1 }, "j"]));
  assert(seen.slice(3).every(r => r.url.pathname + r.url.search === "/v2/sandboxes/s/jobs/j?wait_seconds=20"));
});

test("a time limit ends only the wait, with every read in time for it", async (t) => {
  clock(t);
  const { heaven, seen } = serve(r => r.url.pathname === "/v2/sandboxes/s" ? sandbox("running") : job("running"));
  const box = await heaven.sandboxes.get("s");
  await assert.rejects(box.exec("sleep 9", { timeoutMs: 3500 }), (err: unknown) => {
    assert(err instanceof SandboxTimeout);
    assert.equal((err.handle as SandboxJob).state, "running");
    return true;
  });
  assert.equal(performance.now(), 3500);
  seen.slice(2).forEach((r, i) => {
    assert(r.at - seen[i + 1]!.at >= 250, "polled too fast");
    assert(Number(r.url.searchParams.get("wait_seconds")) * 1000 + 1000 <= 3500 - r.at || !r.url.searchParams.has("wait_seconds"));
  });
  assert(seen.every(r => r.method !== "DELETE" && !r.url.pathname.endsWith("/cancel")));
});

test("aborting ends a held wait at once and leaves the command alone", async () => {
  const abort = new AbortController();
  const { heaven, seen } = serve(r => {
    if (r.url.pathname === "/v2/sandboxes/s") return sandbox("running");
    if (r.method === "POST") return job("running");
    setImmediate(() => abort.abort());
    return "hang";
  });
  await assert.rejects((await heaven.sandboxes.get("s")).exec("sleep 9", { signal: abort.signal }), { name: "AbortError" });
  assert.equal(seen.length, 3);
});

test("a command without a result says so and keeps its ID", async () => {
  const { heaven } = script(sandbox("running"),
    job("unknown", { reason: { code: "result_lost", message: "Heaven lost the result of this command." } }), job("running"), refusal(403, "permission_missing"));
  const box = await heaven.sandboxes.get("s");
  await assert.rejects(box.exec("make"), { code: "job_failed", job: "j", state: "unknown", message: "Command j has no exit code. Heaven lost the result of this command." });
  await assert.rejects(box.exec("make"), { code: "permission_missing", job: "j" });
});

test("output that is not text keeps its bytes, and a stream goes on where it was", async (t) => {
  clock(t);
  // A finished command can have more output than one answer holds.
  const { heaven, paths } = script(sandbox("running"), job("running"),
    job("running", { encoding: "base64", stdout: "/w==", next: "3.0" }), job("running", { next: "3.0" }),
    job("finished", { stdout: "a", stderr: "é", next: "4.2" }), job("finished", { stdout: "b", next: "5.2" }), job("finished", { next: "5.2" }));
  const started = await (await heaven.sandboxes.get("s")).exec("cmd", { wait: false });
  const chunks: SandboxJob[] = [];
  for await (const chunk of started.stream("2.0")) chunks.push(chunk);
  assert.deepEqual(chunks.map(c => [...c.stdoutRaw]), [[255], [97], [98]]);
  assert.deepEqual(chunks.map(c => c.stderr), ["", "é", ""]);
  assert.deepEqual(paths().slice(2), ["2.0", "3.0", "3.0", "4.2", "5.2"].map(after => `GET /v2/sandboxes/s/jobs/j/logs?after=${after}&wait_seconds=20`));
});

test("live output outlasts a lost connection, with nothing missing, doubled or run twice", async (t) => {
  clock(t);
  const output = Buffer.from("héllo wörld");
  let lost = 30;
  const { heaven, seen } = serve(r => {
    if (r.url.pathname === "/v2/sandboxes/s") return sandbox("running");
    if (r.method === "POST") return job("running");
    const from = parseInt(r.url.searchParams.get("after") ?? "0");
    if (from === 4 && lost-- > 0) return "drop";
    const part = output.subarray(from, from + 2); // through the middle of a character
    return job(from + 2 < output.length ? "running" : "finished", {
      encoding: "base64", stdout: part.toString("base64"), next: `${from + part.length}.0`, stdout_bytes: output.length, exit_code: 3,
    });
  });
  const box = await heaven.sandboxes.get("s");
  let live = "";
  const result = await box.exec("make", { cwd: "/work/app", env: { CI: "1" }, stdin: Uint8Array.of(255), onStdout: (text) => { live += text; } });
  assert.equal(live, "héllo wörld");
  assert.deepEqual([result.stdout, result.exitCode], ["héllo wörld", 3]);
  assert.deepEqual(seen.filter(r => r.method === "POST").map(r => r.json), [{ command: "make", cwd: "/work/app", env: { CI: "1" }, stdin: "/w==", encoding: "base64" }]);
  await assert.rejects(box.exec("make", { wait: false, onStdout: () => {} }), TypeError);

  // It gives up in the end.
  lost = Infinity;
  const began = performance.now();
  await assert.rejects(box.exec("make", { onStdout: () => {} }), { code: "no_answer", job: "j" });
  assert(performance.now() - began >= 300_000);
});

test("a long output is read whole, and a cancelled command is no error", async (t) => {
  clock(t);
  const { heaven, seen, paths } = script(sandbox("running"), job("finished", { stdout: "a[...]d", truncated: true }),
    job("finished", { stdout: "ab", next: "2", stdout_bytes: 9 }), job("finished", { stdout: "cdefghi", next: "9", stdout_bytes: 9 }),
    job("running"), job("running"), job("cancelled"));
  const box = await heaven.sandboxes.get("s");
  const result = await box.exec("make");
  assert.deepEqual([result.stdout, result.truncated], ["abcdefghi", false]);
  const ended = await (await box.exec("sleep 9", { wait: false })).cancel({ force: true });
  assert.equal(ended.state, "cancelled");
  assert.deepEqual(paths().slice(5), ["POST /v2/sandboxes/s/jobs/j/cancel", "GET /v2/sandboxes/s/jobs/j?wait_seconds=20"]);
  assert.deepEqual(seen[5]!.json, { force: true, wait_seconds: 20 });
});

test("list reads every page and passes the filters on", async () => {
  const { heaven, seen } = script(
    { json: { sandboxes: [sandbox("running", { sandbox: "a" }).json], next_cursor: "more" } },
    { json: { sandboxes: [sandbox("paused", { sandbox: "b" }).json], next_cursor: null } });
  const boxes = await heaven.sandboxes.list({ state: ["running", "paused"], labels: { team: "web", env: "test" } });
  assert.deepEqual(boxes.map(b => [b.id, b.state]), [["a", "running"], ["b", "paused"]]);
  assert.deepEqual(seen.map(r => Object.fromEntries(r.url.searchParams)), [
    { state: "running,paused", label: "team:web,env:test", limit: "200" },
    { state: "running,paused", label: "team:web,env:test", limit: "200", cursor: "more" },
  ]);
});

test("snapshots reads every page", async () => {
  const [a, b] = ["a", "b"].map(snapshot => ({ snapshot, state: "ready" }));
  // A Heaven from before pages has no next_cursor.
  for (const last of [{ next_cursor: null }, {}]) {
    const { heaven, seen } = script({ json: { snapshots: [a], next_cursor: "more" } }, { json: { snapshots: [b], ...last } });
    assert.deepEqual(await heaven.sandboxes.snapshots(), [a, b]);
    assert.deepEqual(seen.map(r => Object.fromEntries(r.url.searchParams)), [{}, { cursor: "more" }]);
  }
});

test("a snapshot waits for the stop and for the copy of the save", async (t) => {
  clock(t);
  let uploads = 9;
  const { heaven, seen } = serve(r => {
    if (r.url.pathname === "/v2/runs/r") return sandbox("stopped");
    if (!r.url.pathname.endsWith("/snapshots")) return sandbox(r.method === "GET" ? "running" : "stopping");
    return uploads-- ? refusal(409, "snapshot_uploading", { retry_after_seconds: 1 }) : { json: { snapshot: "base", state: "ready" } };
  });
  const stopping = await (await heaven.sandboxes.get("s")).stop({ wait: false });
  assert.equal((await stopping.snapshot("base", { idempotencyKey: "pin" })).state, "ready");
  for (const r of seen.slice(3)) {
    assert.deepEqual(r.json, { snapshot: "base", source_run: "r" });
    assert.equal(r.headers.get("idempotency-key"), "pin");
  }
  uploads = Infinity;
  await assert.rejects(stopping.snapshot("slow", { timeoutMs: 20_000 }), SandboxTimeout);
});

test("runBatch bounds live sandboxes, keeps the order and deletes each one", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const active = new Set<string>();
  let peak = 0, next = 0;
  const { heaven, seen } = serve(async r => {
    if (r.url.pathname === "/v2/sandboxes") {
      const id = "s" + next++;
      active.add(id);
      peak = Math.max(peak, active.size);
      return sandbox("running", { sandbox: id });
    }
    const id = r.url.pathname.split("/")[3]!;
    if (r.method === "DELETE") return active.delete(id), sandbox("deleted", { sandbox: id });
    if (r.json.command === "0") await gate;
    if (r.json.command === "1") release();
    return job("finished", { exit_code: Number(r.json.command) });
  });
  const options = { maxConcurrency: 2, snapshot: "ready" };
  await assert.rejects(heaven.sandboxes.runBatch(["0"], { maxConcurrency: 0 }), RangeError);
  assert.deepEqual(await heaven.sandboxes.runBatch([], options), []);
  const jobs = await heaven.sandboxes.runBatch(["0", "1", "2"], options);
  assert.deepEqual(jobs.map(j => j.exitCode), [0, 1, 2]);
  assert.equal(peak, 2);
  assert.equal(active.size, 0);
  assert.deepEqual(seen[0]!.json, { snapshot: "ready" });

  // An error starts no more sandboxes.
  const failing = script(sandbox("running"), refusal(403, "permission_missing"), sandbox("deleted"));
  await assert.rejects(failing.heaven.sandboxes.runBatch(["first", "skip"], { maxConcurrency: 1 }), { code: "permission_missing" });
  assert.deepEqual(failing.paths().map(p => p.split("?")[0]), ["POST /v2/sandboxes", "POST /v2/sandboxes/s/exec", "DELETE /v2/sandboxes/s"]);
});

test("runBatch refuses a key, which would give every command the same sandbox", async () => {
  const { heaven, seen, paths } = serve(r => r.method === "DELETE" ? sandbox("deleted") : r.url.pathname.endsWith("/exec") ? job("finished") : sandbox("running"));
  // The types leave it out, but take a variable that has it. JavaScript takes anything.
  const keyed = { maxConcurrency: 2, idempotencyKey: "mine" };
  await assert.rejects(heaven.sandboxes.runBatch(["one", "two"], keyed), { name: "TypeError", message: /idempotencyKey/ });
  assert.deepEqual(paths(), []);
  // Without one, each command still gets its own, and a create takes the caller's.
  await heaven.sandboxes.runBatch(["one", "two"], { ...keyed, idempotencyKey: undefined } as { maxConcurrency: number });
  const creates = seen.filter(r => r.url.pathname === "/v2/sandboxes");
  assert.equal(new Set(creates.map(r => r.headers.get("idempotency-key"))).size, 2);
  await heaven.sandboxes.create({ idempotencyKey: "mine" });
  assert.equal(seen.at(-1)!.headers.get("idempotency-key"), "mine");
});

test("files, transfers and previews keep their bytes and fields", async () => {
  const { heaven, seen, paths } = script(sandbox("running"), { json: { bytes: 1 } }, { text: "\0hi" },
    { json: { run: "r", size: 2, offset: 2, data: "/wA=" } }, { json: { name: "p", revision: 1, visibility: "link", url: "https://3000-s.example.com/.heaven/open#secret" } }, { json: { withdrawn: true } },
    { json: { previews: [{ name: "q", visibility: "private", url: "https://heaven.dev/v1/sandbox/open?host=8080-s.example.com" }] } },
    sandbox("running", { idle_timeout_seconds: 0 }));
  const box = await heaven.sandboxes.get("s");
  const path = "/a b&path=/etc?x#y";
  assert.equal(await box.writeFile(path, Uint8Array.of(255)), 1);
  assert.deepEqual([...seen[1]!.body], [255]);
  assert.equal(seen[1]!.url.searchParams.get("path"), path);
  assert.equal(seen[1]!.headers.get("content-type"), "application/octet-stream");
  assert.deepEqual(await box.readFile(path), Uint8Array.of(0, 104, 105));
  const step = { id: "t", direction: "download", step: "chunk", path: "/work/a" };
  assert.deepEqual((await box.transfer(step, "r", Uint8Array.of(1))).data, Uint8Array.of(255, 0));
  assert.deepEqual(seen[3]!.json, { transfer: step, run: "r", data: "AQ==" });
  const preview = await box.preview(3000, { visibility: "link", expiresInSeconds: 60 });
  assert.equal(preview.origin, "https://3000-s.example.com");
  assert.deepEqual(seen[4]!.json, { port: 3000, visibility: "link", expires_in_seconds: 60 });
  assert.ok(await box.withdraw(preview.name, preview.revision));
  assert.equal(paths()[5], "POST /v2/sandboxes/s/previews/withdraw");
  // A program does not go through the page that signs people in.
  assert.equal((await box.previews())[0]!.origin, "https://8080-s.example.com");
  assert.deepEqual(heaven.previewHeaders(), { "Heaven-Api-Key": "project-key" });
  assert.equal((await box.update({ idleTimeoutSeconds: 0 })).status.idle_timeout_seconds, 0);
  assert.deepEqual([paths()[7], seen[7]!.json], ["PATCH /v2/sandboxes/s", { idle_timeout_seconds: 0 }]);
});

test("a name or ID that could change the address is refused before anything is sent", async () => {
  const { heaven, seen } = serve(() => sandbox("running"));
  const api = heaven.sandboxes;
  const box = await api.get("s");
  for (const bad of ["", "../x", "a/b", "..", "https://evil.example", "a?b", "a#b", "a%2fb", "é", "x".repeat(65)]) {
    const calls = [() => api.get(bad), () => api.getRun(bad), () => api.deleteSnapshot(bad), () => box.result(bad), () => box.logs(bad), () => box.exec("true", { idempotencyKey: bad })];
    for (const call of calls) await assert.rejects(async () => call(), { code: "invalid_request" }, bad);
  }
  assert.equal(seen.length, 1);
});
