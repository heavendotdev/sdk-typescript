import assert from "node:assert/strict";
import { test } from "node:test";
import { HeavenError, SandboxTimeout } from "../src/index.ts";
import { serve, type Reply } from "./server.ts";

const running = { sandbox: "s", ticket: "t", phase: "running", pending: false };
const queued = { ...running, phase: "queued", pending: true };
const closed = { ...running, phase: "closed", outcome: "destroyed" };

test("project key, detached ticket, timeout, abort, cancellation and failed transition", async (t) => {
  const replies: Reply[] = [
    { status: 202, json: queued }, { json: queued }, { json: closed },
    { status: 403, json: { error: "wrong project", code: "forbidden" } }, { json: closed },
  ];
  const { heaven, seen, close } = await serve(() => replies.shift()!, { apiKey: "project-key" });
  t.after(close);
  const box = await heaven.sandboxes.create({ name: "demo", wait: false });
  assert.equal(seen[0]?.headers.authorization, "Bearer project-key");
  assert.deepEqual(seen[0]?.json, { name: "demo" });
  await assert.rejects(box.wait({ timeoutMs: 5 }), SandboxTimeout);
  await assert.rejects(box.wait({ signal: AbortSignal.abort() }), { name: "AbortError" });
  const found = await heaven.sandboxes.ticket(box.ticket);
  await found.cancel();
  assert.equal(seen[1]?.url.searchParams.get("ticket"), "t");
  assert.deepEqual(seen[2]?.json, { ticket: "t", action: "cancel" });
  await assert.rejects(heaven.sandboxes.connect("other"), { kind: "forbidden", status: 403 });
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
  await assert.rejects(heaven.sandboxes.withSandbox({}, async (box) => {
    const job = await box.exec("cmd", { wait: false, requestId: "j" });
    const result = await job.wait();
    assert.equal(result.exitCode, 7);
    assert.equal(result.text, "ok\n");
    assert.deepEqual((await box.logs(job.job, 2)).output, Uint8Array.of(255));
    assert.equal(await box.writeFile("/a b", Uint8Array.of(255)), 1);
    assert.deepEqual(await box.readFile("/a b"), Uint8Array.of(0, 104, 105));
    const preview = await box.preview(3000);
    assert.ok(await box.withdraw(preview.name, preview.revision));
    throw new Error("callback");
  }), /callback/);
  assert.deepEqual(seen.slice(2, 4).map((r) => r.headers["idempotency-key"]), ["j", "j"]);
  assert.deepEqual(seen[2]?.json, seen[3]?.json);
  assert.equal(seen[4]?.url.pathname, "/v1/sandbox/result");
  assert.equal(seen[5]?.url.searchParams.get("offset"), "2");
  assert.equal(seen[6]?.body[0], 255);
  assert.equal(seen[7]?.url.searchParams.get("path"), "/a b");
  assert.equal(seen[8]?.json.visibility, "private");
  assert.equal(seen.at(-1)?.url.pathname, "/v1/sandbox/delete");
});

test("project, storage quote, extension and generated job IDs", async (t) => {
  const storage = { json: { storage: { save: "save", quote: "price", maximum: 20, micros_per_gib_second: 0, micros_per_gib_30_days: 20_000 } } };
  const replies: Reply[] = [{ json: { selected: "p" } }, { json: running }, storage, storage, storage,
    "drop", { status: 202, json: { job: "j", pending: true } }];
  const { heaven, seen, close } = await serve(() => replies.shift()!);
  t.after(close);
  const api = heaven.sandboxes;
  assert.equal((await api.project()).selected, "p");
  const box = await api.connect("s");
  assert.equal((await box.storage("save")).storage.save, "save");
  const price = (await box.quote(90)).storage;
  assert.equal(price.maximum, 20);
  assert.equal(price.micros_per_gib_30_days, 20_000);
  await box.extend(price.quote!, { requestId: "extend-1" });
  await box.exec("true", { wait: false });
  assert.equal(seen[2]?.url.searchParams.get("save"), "save");
  assert.deepEqual(seen[3]?.json, { sandbox: "s", seconds: 90 });
  assert.deepEqual(seen[4]?.json, { sandbox: "s", quote: "price" });
  assert.equal(seen[4]?.headers["idempotency-key"], "extend-1");
  assert.deepEqual(seen[5]?.json, seen[6]?.json);
  for (const r of seen.slice(5)) assert.equal(r.json.job, r.headers["idempotency-key"]);
});

test("poll failures keep the ticket or job ID and list exposes the creation time", async (t) => {
  const denied = { status: 403, json: { error: "cannot poll", code: "forbidden" } };
  const created = "2026-12-13T10:01:00Z";
  const replies: Reply[] = [
    { status: 202, json: queued }, denied, { json: running },
    { status: 202, json: { job: "j", pending: true } }, denied,
    { json: { job: "j", pending: false, exit_code: 7 } },
    { json: { sandboxes: [{ ...running, created_at: created }] } },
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
  assert.equal((await api.list())[0]?.createdAt, created);
  assert.deepEqual(seen.map((r) => r.method), ["POST", "GET", "GET", "POST", "GET", "GET", "GET"]);
});
