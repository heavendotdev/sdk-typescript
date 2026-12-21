import assert from "node:assert/strict";
import { test } from "node:test";
import { HeavenError, Sandbox, SandboxFailed, SandboxTimeout } from "../src/index.ts";
import { serve, type Reply } from "./server.ts";

const running = { sandbox: "s", ticket: "t", phase: "running", pending: false };
const queued = { ...running, phase: "queued", pending: true };
const closed = { ...running, phase: "closed", outcome: "destroyed" };
const stopped = { ...running, phase: "closed", outcome: "suspended", persistence: "files" };
const suspended = { ...stopped, persistence: "memory" };

test("status keeps an optional exact compute rate", async (t) => {
  const usage = { rate: 5, held: 270, charged: 0, elapsed: 0, rate_nanos: 4500 };
  const { heaven, close } = await serve(() => ({ json: { ...running, usage } }));
  t.after(close);
  const box = await heaven.sandboxes.connect("s");
  assert.equal(box.status.usage?.rate, 5);
  assert.equal(box.status.usage?.rate_nanos, 4500);
});

test("snapshot retries the same change only while its upload is pending", async (t) => {
  const uploading = { status: 409, json: { code: "snapshot_uploading", error: "uploading" }, headers: { "Retry-After": "1" } };
  const replies: Reply[] = [
    { json: { ...suspended, checkpoint: "local" } }, uploading,
    { json: { snapshots: [{ snapshot: "base", phase: "ready" }] } },
    { status: 409, json: { code: "conflict", error: "stale" } }, { ...uploading, status: 403 }, uploading,
  ];
  const { heaven, seen, close } = await serve(() => replies.shift()!);
  t.after(close);
  const source = await heaven.sandboxes.connect("s");
  assert.equal((await source.snapshot("base")).phase, "ready");
  const key = seen[1]?.headers["idempotency-key"];
  assert.ok(key);
  for (const request of seen.slice(1)) {
    assert.equal(request.url.pathname, "/v1/sandboxes/s/snapshots");
    assert.equal(request.headers["idempotency-key"], key);
    assert.deepEqual(request.json, { snapshot: "base", source_ticket: "t" });
  }
  await assert.rejects(source.snapshot("other"), { status: 409, kind: "conflict" });
  await assert.rejects(source.snapshot("other"), { status: 403 });
  await assert.rejects(source.snapshot("slow", { timeoutMs: 100 }), SandboxTimeout);
  await assert.rejects(source.snapshot("cancel", { signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.equal(seen.length, 6);
});

test("snapshots bind the save ticket, create a new sandbox and delete the name", async (t) => {
  const ready = { snapshots: [{ snapshot: "base", phase: "ready" }] };
  const replies: Reply[] = [{ json: stopped }, { json: ready }, { json: ready }, { json: running },
    { json: { snapshots: [{ snapshot: "base", phase: "deleted" }] } }];
  const { heaven, seen, close } = await serve(() => replies.shift()!);
  t.after(close);
  const source = await heaven.sandboxes.connect("s");
  assert.equal((await source.snapshot("base")).snapshot, "base");
  assert.deepEqual(await heaven.sandboxes.snapshots(), ready.snapshots);
  await heaven.sandboxes.create({ snapshot: "base" });
  assert.equal((await heaven.sandboxes.deleteSnapshot("base")).phase, "deleted");
  assert.deepEqual(seen[1]?.json, { snapshot: "base", source_ticket: "t" });
  assert.deepEqual(seen[3]?.json, { snapshot: "base" });
  assert.equal(seen[4]?.method, "DELETE");
  assert.equal(seen[4]?.url.pathname, "/v1/snapshots/base");
});

test("fork pins the stopped generation and returns an independent handle", async (t) => {
  const replies: Reply[] = [{ json: stopped }, { json: { ...running, sandbox: "copy", ticket: "u" } }];
  const { heaven, seen, close } = await serve(() => replies.shift()!);
  t.after(close);
  const source = await heaven.sandboxes.connect("s");
  const child = await source.fork({ name: "child", requestId: "op" });
  assert.equal(child.id, "copy");
  assert.equal(source.id, "s");
  assert.equal(seen[1]?.url.pathname, "/v1/sandboxes/s/fork");
  assert.deepEqual(seen[1]?.json, { name: "child", source_ticket: "t" });
});

test("project key, detached ticket, timeout, abort, cancellation and failed transition", async (t) => {
  const replies: Reply[] = [
    { status: 202, json: queued }, { json: queued }, { json: closed },
    { status: 403, json: { error: "wrong project", code: "forbidden" } }, { json: closed },
  ];
  const { heaven, seen, close } = await serve(() => replies.shift()!, { apiKey: "project-key" });
  t.after(close);
  const box = await heaven.sandboxes.create({ name: "demo", wait: false, nested: true, idleSeconds: 30, onIdle: "files", template: "a".repeat(64), templateDigest: "b".repeat(64) });
  assert.equal(seen[0]?.headers.authorization, "Bearer project-key");
  assert.equal(seen[0]?.method, "POST");
  assert.equal(seen[0]?.url.pathname, "/v1/sandboxes");
  assert.deepEqual(seen[0]?.json, { name: "demo", nested: true, idle_seconds: 30, on_idle: "files", template: "a".repeat(64), template_digest: "b".repeat(64) });
  await assert.rejects(box.wait({ timeoutMs: 5 }), SandboxTimeout);
  await assert.rejects(box.wait({ signal: AbortSignal.abort() }), { name: "AbortError" });
  const found = await heaven.sandboxes.ticket(box.ticket);
  await found.cancel({ requestId: "cancel-1" });
  assert.equal(seen[1]?.url.pathname, "/v1/sandbox-tickets/t");
  assert.equal(seen[2]?.method, "POST");
  assert.equal(seen[2]?.url.pathname, "/v1/sandbox-tickets/t/cancel");
  assert.deepEqual(seen[2]?.json, {});
  assert.equal(seen[2]?.headers["idempotency-key"], "cancel-1");
  await assert.rejects(heaven.sandboxes.connect("other"), { kind: "forbidden", status: 403 });
  assert.equal(seen[3]?.url.pathname, "/v1/sandboxes/other");
  await assert.rejects(heaven.sandboxes.create(), { kind: "sandbox_failed" });
});

test("retry with the same job ID, resume by job, files, logs, private previews and cleanup", async (t) => {
  const replies: Reply[] = [
    { status: 202, json: queued }, { json: running }, "drop", { status: 202, json: { job: "j", pending: true } },
    { json: { job: "j", pending: false, exit_code: 7, output: "b2sK" } },
    { json: { output: "/w==", next: 3 } }, { json: { bytes: 1 } }, { status: 200, text: "\0hi" },
    { json: { name: "demo", revision: 1 } }, { json: { withdrawn: true } }, { json: closed },
  ];
  const { heaven, seen, close } = await serve(() => replies.shift()!);
  t.after(close);
  const path = "/a b&path=/etc?x#y";
  await assert.rejects(heaven.sandboxes.withSandbox({}, async (box) => {
    const job = await box.exec("cmd", { wait: false, requestId: "j" });
    const result = await job.wait();
    assert.equal(result.exitCode, 7);
    assert.equal(result.text, "ok\n");
    assert.deepEqual((await box.logs(job.job, 2)).output, Uint8Array.of(255));
    assert.equal(await box.writeFile(path, Uint8Array.of(255)), 1);
    assert.deepEqual(await box.readFile(path), Uint8Array.of(0, 104, 105));
    const preview = await box.preview(3000);
    assert.ok(await box.withdraw(preview.name, preview.revision));
    throw new Error("callback");
  }), /callback/);
  assert.equal(seen[1]?.url.pathname, "/v1/sandbox-tickets/t");
  for (const r of seen.slice(2, 4)) {
    assert.equal(r.method, "POST");
    assert.equal(r.url.pathname, "/v1/sandboxes/s/exec");
    assert.equal(r.headers["idempotency-key"], "j");
  }
  assert.deepEqual(seen[2]?.json, { command: "cmd", job: "j" });
  assert.deepEqual(seen[2]?.json, seen[3]?.json);
  assert.equal(seen[4]?.url.pathname, "/v1/sandboxes/s/jobs/j");
  assert.equal(seen[5]?.url.pathname, "/v1/sandboxes/s/jobs/j/logs");
  assert.equal(seen[5]?.url.searchParams.get("offset"), "2");
  assert.equal(seen[6]?.url.pathname, "/v1/sandboxes/s/files");
  assert.equal(seen[6]?.headers["content-type"], "application/octet-stream");
  assert.equal(seen[6]?.body[0], 255);
  const query = "?" + new URLSearchParams({ path });
  assert.equal(seen[6]?.url.search, query);
  assert.equal(seen[7]?.method, "GET");
  assert.equal(seen[7]?.url.pathname, "/v1/sandboxes/s/files");
  assert.equal(seen[7]?.url.search, query);
  assert.equal(seen[8]?.url.pathname, "/v1/sandboxes/s/previews");
  assert.deepEqual(seen[8]?.json, { port: 3000, visibility: "private" });
  assert.equal(seen[9]?.url.pathname, "/v1/sandboxes/s/previews/withdraw");
  assert.deepEqual(seen[9]?.json, { name: "demo", revision: 1 });
  const cleanup = seen.at(-1)!;
  assert.equal(cleanup.method, "DELETE");
  assert.equal(cleanup.url.pathname, "/v1/sandboxes/s");
  assert.equal(cleanup.body.length, 0);
  assert.ok(cleanup.headers["idempotency-key"]);
});

test("project, wallet, storage quote, extension and generated job IDs", async (t) => {
  const storage = { json: { storage: { save: "save", quote: "price", maximum: 20, micros_per_gib_second: 0, micros_per_gib_30_days: 20_000 } } };
  const replies: Reply[] = [{ json: { selected: "p", project: { cap: 0 } } }, { json: { available: 5, cap: null } }, { json: running }, storage, storage, storage,
    "drop", { status: 202, json: { job: "j", pending: true } }];
  const { heaven, seen, close } = await serve(() => replies.shift()!);
  t.after(close);
  const api = heaven.sandboxes;
  const project = await api.project();
  assert.equal(project.selected, "p");
  assert.equal(project.project.cap, 0);
  const wallet = await api.wallet();
  assert.equal(wallet.available, 5);
  assert.equal(wallet.cap, null);
  const box = await api.connect("s");
  assert.equal((await box.storage("save")).storage.save, "save");
  const price = (await box.quote(90)).storage;
  assert.equal(price.maximum, 20);
  assert.equal(price.micros_per_gib_30_days, 20_000);
  await box.extend(price.quote!, { requestId: "extend-1" });
  await box.exec("true", { wait: false });
  assert.deepEqual(seen.slice(0, 3).map((r) => r.url.pathname), ["/v1/project/", "/v1/project/wallet", "/v1/sandboxes/s"]);
  assert.equal(seen[3]?.url.pathname, "/v1/sandboxes/s/storage");
  assert.equal(seen[3]?.url.searchParams.get("save"), "save");
  assert.equal(seen[4]?.url.pathname, "/v1/sandboxes/s/storage/quote");
  assert.deepEqual(seen[4]?.json, { seconds: 90 });
  assert.equal(seen[5]?.url.pathname, "/v1/sandboxes/s/storage/extend");
  assert.deepEqual(seen[5]?.json, { quote: "price" });
  assert.equal(seen[5]?.headers["idempotency-key"], "extend-1");
  assert.deepEqual(seen[6]?.json, seen[7]?.json);
  for (const r of seen.slice(6)) assert.equal(r.json.job, r.headers["idempotency-key"]);
});

test("poll failures keep the ticket or job ID and list exposes the creation time", async (t) => {
  const denied = { status: 403, json: { error: "cannot poll", code: "forbidden" } };
  const created = "2026-12-13T10:01:00Z";
  const replies: Reply[] = [
    { status: 202, json: queued }, denied, { json: running },
    { status: 202, json: { job: "j", pending: true } }, denied,
    { json: { job: "j", pending: false, exit_code: 7 } },
    { json: { sandboxes: [{ ...running, created_at: created, persistence: "files" }] } },
  ];
  const { heaven, seen, close } = await serve(() => replies.shift()!);
  t.after(close);
  const api = heaven.sandboxes;
  function refused(operationId: string) {
    return (err: unknown) => {
      assert(err instanceof HeavenError);
      assert.equal(err.kind, "forbidden");
      assert.equal(err.status, 403);
      assert.equal(err.message, "cannot poll");
      assert.equal(err.operationId, operationId);
      return true;
    };
  }
  await assert.rejects(api.create(), refused("t"));
  const box = await api.ticket("t");
  assert.equal(box.createdAt, undefined);
  await assert.rejects(box.exec("cmd"), refused("j"));
  assert.equal((await box.result("j")).exitCode, 7);
  const [listed] = await api.list();
  assert.equal(listed?.createdAt, created);
  assert.equal(listed?.status.persistence, "files");
  assert.deepEqual(seen.map((r) => `${r.method} ${r.url.pathname}`), [
    "POST /v1/sandboxes", "GET /v1/sandbox-tickets/t", "GET /v1/sandbox-tickets/t",
    "POST /v1/sandboxes/s/exec", "GET /v1/sandboxes/s/jobs/j", "GET /v1/sandboxes/s/jobs/j", "GET /v1/sandboxes",
  ]);
});

test("stop needs files and suspend needs memory, and a mismatch fails with the ticket and final snapshot", async (t) => {
  const replies: Reply[] = [
    { status: 202, json: { ...running, ticket: "stop-t", phase: "closing", pending: true } }, { json: { ...stopped, ticket: "stop-t" } },
    { status: 202, json: { ...running, ticket: "sus-t", phase: "closing", pending: true } }, { json: { ...stopped, ticket: "sus-t" } },
    { json: { ...suspended, ticket: "bare", persistence: undefined } },
    { json: { ...suspended, ticket: "mem" } },
    { json: { ...suspended, ticket: "ok" } },
  ];
  const { heaven, seen, close } = await serve(() => replies.shift()!);
  t.after(close);
  const box = new Sandbox(heaven, running);
  function mismatch(ticket: string, persistence: string | undefined) {
    return (err: unknown) => {
      assert(err instanceof SandboxFailed);
      assert(err instanceof HeavenError);
      assert.equal(err.kind, "sandbox_failed");
      assert.equal(err.operationId, ticket);
      assert.equal(err.handle.ticket, ticket);
      assert.equal(err.handle.pending, false);
      assert.equal(err.handle.status.outcome, "suspended");
      assert.equal(err.handle.status.persistence, persistence);
      return true;
    };
  }

  const done = await box.stop({ requestId: "stop-1" });
  assert.equal(done.status.persistence, "files");
  await assert.rejects(box.suspend(), mismatch("sus-t", "files"));
  await assert.rejects(box.suspend(), mismatch("bare", undefined));
  await assert.rejects(box.stop(), mismatch("mem", "memory"));
  assert.equal((await box.suspend()).status.persistence, "memory");

  // Each wait read its own ticket and sent no further change.
  assert.deepEqual(seen.map((r) => `${r.method} ${r.url.pathname}`), [
    "POST /v1/sandboxes/s/stop", "GET /v1/sandbox-tickets/stop-t",
    "POST /v1/sandboxes/s/suspend", "GET /v1/sandbox-tickets/sus-t",
    "POST /v1/sandboxes/s/suspend", "POST /v1/sandboxes/s/stop", "POST /v1/sandboxes/s/suspend",
  ]);
  for (const r of seen.filter((r) => r.method === "POST")) {
    assert.deepEqual(r.json, {});
    assert.ok(r.headers["idempotency-key"]);
  }
  assert.equal(seen[0]?.headers["idempotency-key"], "stop-1");
});

test("start and resume send only size and seconds, and delete retries exactly with no body", async (t) => {
  const replies: Reply[] = [
    { json: { ...suspended, phase: "suspended" } },
    { status: 202, json: { ...running, ticket: "r", phase: "resuming", pending: true } }, { json: { ...running, ticket: "r" } },
    { json: { ...running, ticket: "st" } },
    { json: { ...running, ticket: "bad", phase: "closed", outcome: "cancelled" } },
    "drop", { json: closed },
    { json: { ...stopped, ticket: "wrong" } },
  ];
  const { heaven, seen, close } = await serve(() => replies.shift()!);
  t.after(close);
  const box = await heaven.sandboxes.connect("s");
  assert.equal(box.status.phase, "suspended");
  assert.equal(box.status.persistence, "memory");

  const resumed = await box.resume({ size: "small", seconds: 120, requestId: "resume-1" });
  assert.equal(resumed.status.phase, "running");
  assert.equal((await box.start()).ticket, "st");
  await assert.rejects(box.start({ seconds: 60 }), (err: unknown) => err instanceof SandboxFailed && err.operationId === "bad" && err.message === "cancelled");

  const gone = await box.delete({ requestId: "delete-1" });
  assert.equal(gone.status.outcome, "destroyed");
  await assert.rejects(box.destroy(), { kind: "sandbox_failed", operationId: "wrong" });

  assert.deepEqual(seen.map((r) => `${r.method} ${r.url.pathname}`), [
    "GET /v1/sandboxes/s",
    "POST /v1/sandboxes/s/resume", "GET /v1/sandbox-tickets/r",
    "POST /v1/sandboxes/s/start", "POST /v1/sandboxes/s/start",
    "DELETE /v1/sandboxes/s", "DELETE /v1/sandboxes/s", "DELETE /v1/sandboxes/s",
  ]);
  assert.deepEqual(seen[1]?.json, { size: "small", seconds: 120 });
  assert.equal(seen[1]?.headers["idempotency-key"], "resume-1");
  assert.deepEqual(seen[3]?.json, {});
  assert.deepEqual(seen[4]?.json, { seconds: 60 });
  for (const r of seen.slice(5)) {
    assert.equal(r.body.length, 0);
    assert.equal(r.headers["content-type"], undefined);
  }
  assert.deepEqual(seen.slice(5, 7).map((r) => r.headers["idempotency-key"]), ["delete-1", "delete-1"]);
  assert.ok(seen[7]?.headers["idempotency-key"]);
  assert.notEqual(seen[7]?.headers["idempotency-key"], "delete-1");
});

test("detached changes return on acceptance, and a timed-out handle waits again on its ticket", async (t) => {
  const pending = (ticket: string) => ({ status: 202, json: { ...running, ticket, phase: "closing", pending: true } });
  const replies: Reply[] = [
    pending("d"), { json: { ...stopped, ticket: "d" } },
    pending("w"), { json: { ...suspended, ticket: "w", phase: "closing", pending: true } }, { json: { ...stopped, ticket: "w" } },
    pending("x"), { json: { ...closed, ticket: "x" } },
  ];
  const { heaven, seen, close } = await serve(() => replies.shift()!);
  t.after(close);
  const box = new Sandbox(heaven, running);

  const detached = await box.stop({ wait: false });
  assert.equal(detached.pending, true);
  assert.equal(seen.length, 1);
  assert.equal((await detached.wait()).status.persistence, "files");

  // The handle keeps what the suspend asked for, so a later wait still checks it.
  const timeout = await box.suspend({ timeoutMs: 0 }).catch((err: unknown) => err);
  assert(timeout instanceof SandboxTimeout);
  assert.equal(timeout.handle.pending, true);
  await assert.rejects((timeout.handle as Sandbox).wait(), (err: unknown) => err instanceof SandboxFailed && err.operationId === "w");

  const abort = new AbortController();
  const deleting = box.delete({ signal: abort.signal });
  setTimeout(() => abort.abort(), 100);
  await assert.rejects(deleting, { name: "AbortError" });
  assert.equal((await heaven.sandboxes.ticket("x")).status.outcome, "destroyed");

  assert.deepEqual(seen.map((r) => `${r.method} ${r.url.pathname}`), [
    "POST /v1/sandboxes/s/stop", "GET /v1/sandbox-tickets/d",
    "POST /v1/sandboxes/s/suspend", "GET /v1/sandbox-tickets/w", "GET /v1/sandbox-tickets/w",
    "DELETE /v1/sandboxes/s", "GET /v1/sandbox-tickets/x",
  ]);
});

test("path segments are checked before anything is sent", async (t) => {
  const { heaven, seen, close } = await serve(() => ({ json: running }));
  t.after(close);
  const api = heaven.sandboxes;
  const box = new Sandbox(heaven, running);
  const invalid = { kind: "invalid" };
  for (const bad of ["", "../x", "a/b", "a\\b", "..", "https://evil.example", "//evil.example", "a?b", "a#b", "a%2fb", "é", "x".repeat(65)]) {
    await assert.rejects(api.connect(bad), invalid, bad);
    await assert.rejects(api.ticket(bad), invalid, bad);
    await assert.rejects(box.result(bad), invalid, bad);
    await assert.rejects(box.logs(bad), invalid, bad);
    await assert.rejects(box.exec("true", { requestId: bad }), invalid, bad);
    const stray = new Sandbox(heaven, { ...running, sandbox: bad, ticket: bad, pending: true });
    await assert.rejects(stray.delete(), invalid, bad);
    await assert.rejects(stray.readFile("/etc/hostname"), invalid, bad);
    await assert.rejects(stray.cancel(), invalid, bad);
    await assert.rejects(stray.wait(), invalid, bad);
  }
  assert.equal(seen.length, 0);
  await api.connect("A-z_09".padEnd(64, "x"));
  assert.equal(seen[0]?.url.pathname, `/v1/sandboxes/${"A-z_09".padEnd(64, "x")}`);
});

test("stream resumes on byte boundaries, waits through quiet polls and stops at completion", async (t) => {
  const replies: Reply[] = [{json: running}, {json: { job: "j", pending: true }},
    {json: {output: "/w==", next: 3, pending: true}}, {json: {next: 3, pending: true}},
    {json: {output: "YQ==", next: 4, pending: false, exit_code: 7}},
    {json: {output: "YQ==", next: 3, pending: false}}];
  const { heaven, seen, close } = await serve(() => replies.shift()!);
  t.after(close);
  const job = await (await heaven.sandboxes.connect("s")).exec("cmd", {requestId: "j", wait: false});
  const bytes = [];
  for await (const part of job.stream(2)) bytes.push(...part);
  assert.deepEqual(bytes, [255, 97]);
  await assert.rejects(job.stream(3).next(), /position/);
  await assert.rejects(job.stream(0, {signal: AbortSignal.abort()}).next(), {name: "AbortError"});
  assert.deepEqual(seen.slice(2).map(r => r.url.searchParams.get("offset")), ["2", "3", "3", "3"]);
  assert.ok(seen.slice(2).every(r => r.method === "GET" && r.url.pathname.endsWith("/jobs/j/logs")));
});

test("runBatch bounds live sandboxes, keeps exit codes in order and deletes each one", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const active = new Set<string>();
  let peak = 0, next = 0;
  const { heaven, seen, close } = await serve(async r => {
    if (r.url.pathname === "/v1/sandboxes") {
      const sandbox = "s" + next++;
      active.add(sandbox);
      peak = Math.max(peak, active.size);
      return { json: { ...running, sandbox } };
    }
    const sandbox = r.url.pathname.split("/")[3]!;
    if (r.method === "DELETE") {
      active.delete(sandbox);
      return { json: { ...closed, sandbox } };
    }
    if (r.json.command === "0") await gate;
    if (r.json.command === "1") release();
    return { json: { sandbox, job: r.json.job, pending: false, exit_code: Number(r.json.command) } };
  }, { timeoutMs: 2000 });
  t.after(close);
  const opts = { maxConcurrency: 2, seconds: 30, snapshot: "ready" };
  await assert.rejects(heaven.sandboxes.runBatch(["0"], { ...opts, maxConcurrency: 0 }), RangeError);
  assert.deepEqual(await heaven.sandboxes.runBatch([], opts), []);
  const jobs = await heaven.sandboxes.runBatch(["0", "1", "2"], opts);
  assert.deepEqual(jobs.map(j => j.exitCode), [0, 1, 2]);
  assert.equal(peak, 2);
  assert.equal(active.size, 0);
  assert.equal(new Set(seen.map(r => r.headers["idempotency-key"])).size, 9);
  assert.deepEqual(seen[0]!.json, { seconds: 30, snapshot: "ready" });
});

test("a sandbox's refusal keeps its code, status and Retry-After", async (t) => {
  for (const code of ["sandbox_busy", "sandbox_not_running", "file_refused"] as const) {
    const replies: Reply[] = [{ json: running }, { status: 409, json: { error: "refused", code }, headers: { "Retry-After": "1" } }];
    const { heaven, close } = await serve(() => replies.shift()!);
    t.after(close);
    const box = await heaven.sandboxes.connect("s");
    await assert.rejects(box.exec("cmd", { requestId: "j" }), { kind: code, status: 409, retryAfter: 1 });
  }
});

test("runBatch cleans up errors, including a cancellation race, and stops submissions", async (t) => {
  const denied = { status: 403, json: { error: "denied", code: "forbidden" } };
  for (const replies of [
    [{ json: running }, denied, { json: closed }],
    [{ json: queued }, denied, { json: closed }],
    [{ json: queued }, denied, { status: 409, json: { error: "conflict", code: "conflict" } }, { json: running }, { json: closed }],
  ]) {
    const count = replies.length;
    const { heaven, seen, close } = await serve(() => replies.shift()!);
    t.after(close);
    await assert.rejects(heaven.sandboxes.runBatch(["first", "skip"], { seconds: 30, maxConcurrency: 1 }), HeavenError);
    assert.equal(seen.length, count);
    assert.equal(seen.filter(r => r.url.pathname === "/v1/sandboxes").length, 1);
    assert.equal(seen.at(-1)!.url.pathname, seen[1]!.method === "GET" && count === 3
      ? "/v1/sandbox-tickets/t/cancel" : "/v1/sandboxes/s");
  }
});

test("waitForDurable sends the snapshot as soon as the stop finishes locally", async (t) => {
  const replies: Reply[] = [{ json: running }, { json: { ...queued, phase: "stopping" } },
    { json: { ...stopped, checkpoint: "local" } },
    { status: 409, json: { code: "snapshot_uploading", error: "uploading" } },
    { json: { snapshots: [{ snapshot: "ready", phase: "ready" }] } }];
  const { heaven, seen, close } = await serve(() => replies.shift()!);
  t.after(close);
  const box = await (await heaven.sandboxes.connect("s")).stop({ wait: false });
  const receipt = await box.snapshot("ready", { waitForDurable: true, requestId: "pin" });
  assert.equal(receipt.phase, "ready");
  assert.deepEqual(seen.slice(2).map(r => r.url.pathname), [
    "/v1/sandbox-tickets/t", "/v1/sandboxes/s/snapshots", "/v1/sandboxes/s/snapshots",
  ]);
  for (const req of seen.slice(3)) {
    assert.equal(req.method, "POST");
    assert.deepEqual(req.json, { snapshot: "ready", source_ticket: "t" });
    assert.equal(req.headers["idempotency-key"], "pin");
  }
});

test("waitDurable only reads status for this ticket", async (t) => {
  const local = { ...suspended, checkpoint: "local" };
  const replies: Reply[] = [{ json: local }, { json: local }, { json: { ...suspended, checkpoint: "durable" } }];
  const { heaven, seen, close } = await serve(() => replies.shift()!);
  t.after(close);
  const box = await heaven.sandboxes.connect("s");
  const archived = await box.waitDurable();
  assert.equal(await archived.waitDurable(), archived);
  assert.deepEqual(seen.map(r => r.method), ["GET", "GET", "GET"]);
  assert.deepEqual(seen.slice(1).map(r => r.url.pathname), ["/v1/sandbox-tickets/t", "/v1/sandbox-tickets/t"]);
});

test("stop polling an unavailable or changed save", async (t) => {
  const local = { ...suspended, checkpoint: "local" };
  for (const reply of [
    ...["blocked", "expired", "historical"].map(checkpoint => ({ ...local, checkpoint })),
    { ...local, ticket: "other", checkpoint: "durable" }, { ...local, sandbox: "other", checkpoint: "durable" },
  ]) {
    const { heaven, seen, close } = await serve((_, n) => ({ json: n === 1 ? local : reply }));
    t.after(close);
    const box = await heaven.sandboxes.connect("s");
    await assert.rejects(box.waitDurable({ timeoutMs: 0 }), SandboxTimeout);
    await assert.rejects(box.waitDurable(), SandboxFailed);
    assert.deepEqual(seen.map(r => r.method), ["GET", "GET"]);
  }
});

test("sandbox budget travels in exact microdollars",async (t) => {
  const {heaven, seen, close} = await serve(() => ({json: running}));
  t.after(close);
  await assert.rejects(heaven.sandboxes.create({budgetMicros: 0}), RangeError);
  await heaven.sandboxes.create({seconds: 60, budgetMicros: 10000});
  assert.deepEqual(seen[0]?.json, {seconds: 60, budget_micros: 10000});
});

test("create sends the exact outbound restriction", async (t) => {
  const { heaven, seen, close } = await serve(() => ({ json: running }));
  t.after(close);
  for (const outbound of ["off", "integrations", "domains:github.com,*.example.org"] as const) {
    await heaven.sandboxes.create({ outbound });
    assert.deepEqual(seen.at(-1)!.json, { outbound });
  }
});
