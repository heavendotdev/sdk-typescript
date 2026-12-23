// Fields that a start takes: a deadline for the queue, and a fork's labels.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Heaven, Sandbox, SandboxForkOptions } from "../src/index.ts";
import { clock, sandbox, serve, type Reply } from "./server.ts";

/** The body of the change that `call` makes. */
async function sent(call: (heaven: Heaven, box: Sandbox) => Promise<unknown>, before = "stopped") {
  const replies = [sandbox(before, { labels: { run: "7", team: "web" } }), sandbox("running", { sandbox: "c" })];
  const { heaven, seen } = serve(() => replies.shift()!);
  await call(heaven, await heaven.sandboxes.get("s"));
  return seen[1]!.json;
}

test("a queue deadline is sent only when it is set", async () => {
  const changes: [string, (heaven: Heaven, box: Sandbox, queueTimeoutSeconds?: number) => Promise<unknown>, string][] = [
    ["create", (heaven, _, queueTimeoutSeconds) => heaven.sandboxes.create({ queueTimeoutSeconds }), "running"],
    ["start", (_, box, queueTimeoutSeconds) => box.start({ queueTimeoutSeconds }), "stopped"],
    ["resume", (_, box, queueTimeoutSeconds) => box.resume({ queueTimeoutSeconds }), "paused"],
    ["fork", (_, box, queueTimeoutSeconds) => box.fork({ queueTimeoutSeconds }), "stopped"],
  ];
  for (const [name, call, before] of changes) {
    assert.equal((await sent((heaven, box) => call(heaven, box, 600), before)).queue_timeout_seconds, 600, name);
    assert(!("queue_timeout_seconds" in await sent((heaven, box) => call(heaven, box), before)), name);
  }
});

test("a fork has the labels it is given, and none without them", async () => {
  const fork = (options: SandboxForkOptions = {}) => sent((_, box) => box.fork({ name: "copy", ...options }));
  assert.deepEqual(await fork(), { name: "copy", source_run: "r" });
  assert.deepEqual((await fork({ labels: {} })).labels, {});
  assert.deepEqual((await fork({ labels: { run: "8" } })).labels, { run: "8" });

  // The parent's as this client read them.
  const replies = [sandbox("stopped", { labels: { run: "7" } }), sandbox("running", { sandbox: "c", labels: { run: "7" } })];
  const { heaven, seen } = serve(() => replies.shift()!);
  const parent = await heaven.sandboxes.get("s");
  const child = await parent.fork({ labels: parent.labels });
  assert.deepEqual([child.id, child.labels, parent.labels], ["c", { run: "7" }, { run: "7" }]);
  assert.deepEqual(seen[1]!.json.labels, { run: "7" });

  // A repeat with the same key sends the same labels.
  const again = serve(r => sandbox(r.method === "GET" && r.url.pathname === "/v2/sandboxes/s" ? "stopped" : "running", { sandbox: "c" }));
  const box = await again.heaven.sandboxes.get("s");
  await box.fork({ labels: { try: "1" }, idempotencyKey: "k" });
  await box.fork({ labels: { try: "1" }, idempotencyKey: "k" });
  assert.deepEqual(again.seen.slice(1).filter(r => r.method === "POST").map(r => [r.json.labels, r.headers.get("idempotency-key")]),
    [[{ try: "1" }, "k"], [{ try: "1" }, "k"]]);
});

test("Heaven copies a fork's labels only when asked", async () => {
  const fork = (options: SandboxForkOptions = {}) => sent((_, box) => box.fork({ name: "copy", ...options }));
  assert(!("copy_labels" in await fork()));
  assert(!("copy_labels" in await fork({ labels: {} })));
  assert(!("copy_labels" in await fork({ copyLabels: false, labels: { run: "8" } })));
  assert.deepEqual(await fork({ copyLabels: true }), { name: "copy", copy_labels: true, source_run: "r" });
  assert.deepEqual(await fork({ copyLabels: true, labels: { run: "8", team: "" } }),
    { name: "copy", labels: { run: "8", team: "" }, copy_labels: true, source_run: "r" });
});

test("a fork that copies labels is sent again as it was after a lost answer", async (t) => {
  clock(t);
  // Heaven made the copy, but its answer was lost. The repeat is the same
  // request, so Heaven answers with that copy and the labels it got then.
  const child = sandbox("running", { sandbox: "c", labels: { run: "8" } });
  const replies: Reply[] = [sandbox("stopped", { labels: { run: "7", team: "web" } }), "drop", child, child];
  const { heaven, seen } = serve(() => replies.shift()!);
  const copy = await (await heaven.sandboxes.get("s")).fork({ name: "copy", copyLabels: true, labels: { run: "8", team: "" } });
  assert.deepEqual([copy.id, copy.labels], ["c", { run: "8" }]);
  const posts = seen.filter(r => r.method === "POST");
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[0]!.body, posts[1]!.body);
  assert.equal(posts[0]!.headers.get("idempotency-key"), posts[1]!.headers.get("idempotency-key"));
  assert.deepEqual(posts[0]!.json, { name: "copy", labels: { run: "8", team: "" }, copy_labels: true, source_run: "r" });
});
