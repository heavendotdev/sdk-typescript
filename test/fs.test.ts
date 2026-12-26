import assert from "node:assert/strict";
import { test } from "node:test";
import { HeavenError, type SandboxFileEntry, type SandboxFs } from "../src/index.ts";
import { clock, refusal, sandbox, serve, type Reply } from "./server.ts";

async function files(answer: (body: any, n: number) => Reply) {
  let n = 0;
  const server = serve(r => r.url.pathname === "/v2/sandboxes/s" ? sandbox("running") : answer(r.json, ++n));
  const { fs } = await server.heaven.sandboxes.get("s");
  return { fs, sent: () => server.seen.slice(1) };
}

const digest = "0cd1".repeat(16);
const entry = (path: string, kind: SandboxFileEntry["kind"] = "file", size = 1): SandboxFileEntry => ({ path, kind, size });

test("each operation goes to the one address with its own fields", async () => {
  const done = { sandbox: "s" };
  const cases: [(fs: SandboxFs) => Promise<unknown>, object, object, unknown][] = [
    [fs => fs.stat("/work/a b"), { op: "stat", path: "/work/a b" }, { ...done, entry: entry("/work/a b", "symlink", 2 ** 40) }, entry("/work/a b", "symlink", 2 ** 40)],
    [fs => fs.exists("a"), { op: "exists", path: "a" }, { ...done, exists: false }, false],
    [fs => fs.mkdir("a"), { op: "mkdir", path: "a" }, done, undefined],
    [fs => fs.mkdir("a/b", { parents: true, idempotencyKey: "k" }), { op: "mkdir", path: "a/b", parents: true }, done, undefined],
    [fs => fs.remove("a", { idempotencyKey: "k" }), { op: "remove", path: "a" }, done, undefined],
    [fs => fs.rename("a", "b", { idempotencyKey: "k" }), { op: "rename", path: "a", to: "b" }, done, undefined],
    [fs => fs.edit("a", { oldText: "x\n", newText: "" }, { idempotencyKey: "k" }), { op: "edit", path: "a", old_text: "x\n", new_text: "" }, { ...done, sha256: digest }, digest],
    [fs => fs.edit("a", { oldText: "x", newText: "y", expectedSha256: "ab" }), { op: "edit", path: "a", old_text: "x", new_text: "y", expected_sha256: "ab" }, { ...done, sha256: digest }, digest],
  ];
  for (const [call, body, reply, result] of cases) {
    const { fs, sent } = await files(() => ({ json: reply }));
    assert.deepEqual(await call(fs), result);
    const [request, ...more] = sent();
    assert.deepEqual([request!.method, request!.url.pathname, request!.url.search, request!.json, more.length], ["POST", "/v2/sandboxes/s/fs", "", body, 0]);
    const key = request!.headers.get("idempotency-key");
    assert(/idempotencyKey/.test(call.toString()) ? key === "k" : key);
  }
  const { fs, sent } = await files(() => ({ json: done }));
  await assert.rejects(fs.edit("a", { oldText: "", newText: "x" }), { code: "invalid_request", field: "old_text" });
  assert.equal(sent().length, 0);
});

test("list and search read every page, and iterating stops when the caller does", async () => {
  const pages: Record<string, object> = {
    first: { sandbox: "s", entries: [entry("a"), entry("b", "directory", 0)], next: "p2" },
    p2: { sandbox: "s", entries: [], next: "p3" },
    p3: { sandbox: "s", entries: [entry("c", "other", 0)] },
  };
  for (const [op, fields, all, each] of [
    ["list", { path: "d" }, (fs: SandboxFs) => fs.list("d"), (fs: SandboxFs) => fs.iterate("d")],
    ["search", { path: "d", query: "*.ts" }, (fs: SandboxFs) => fs.search("d", "*.ts"), (fs: SandboxFs) => fs.iterateSearch("d", "*.ts")],
  ] as const) {
    const { fs, sent } = await files(body => ({ json: pages[body.cursor ?? "first"] }));
    assert.deepEqual((await all(fs)).map(e => e.path), ["a", "b", "c"]);
    assert.deepEqual(sent().map(r => r.json), [undefined, "p2", "p3"].map(cursor => ({ op, ...fields, ...(cursor && { cursor }), limit: 200 })));
    assert.equal(new Set(sent().map(r => r.headers.get("idempotency-key"))).size, 3);
    for await (const { path } of each(fs)) if (path === "b") break;
    assert.equal(sent().length, 4);
  }
  const abort = new AbortController();
  const slow = await files(body => body.cursor ? (setImmediate(() => abort.abort()), "hang") : { json: pages.first });
  await assert.rejects(slow.fs.list("d", { signal: abort.signal }), { name: "AbortError" });
  assert.equal(slow.sent().length, 2);
});

test("a list follows next_cursor, or the next of an older Heaven, and never goes round", async () => {
  const cases: [object[], number, boolean][] = [
    [[{ next_cursor: "2", next: "2" }, { next_cursor: "3" }, { next_cursor: null }], 3, true],
    [[{ next_cursor: null, next: "2" }, { next: "3" }, {}], 3, true],
    [[{ next_cursor: "2" }, { next_cursor: "2" }], 2, false],
    [[{ next: "2" }, { next: "3" }, { next: "2" }], 3, false],
  ];
  for (const [cursors, asked, whole] of cases) {
    for (const read of [(fs: SandboxFs) => fs.list("d"), (fs: SandboxFs) => fs.search("d", "x")]) {
      const { fs, sent } = await files((_, n) => ({ json: { sandbox: "s", entries: n % 2 ? [] : [entry(`${n}`)], ...cursors[n - 1] } }));
      if (whole) assert.deepEqual((await read(fs)).map(e => e.path), ["2"]);
      else await assert.rejects(read(fs), { code: "no_answer", message: /already read, so the list is not complete/ });
      assert.deepEqual(sent().map(r => r.json.cursor), [undefined, "2", "3"].slice(0, asked));
    }
  }
});

test("a file of up to 1 MiB is read and written in one request", async () => {
  const most = new Uint8Array(1024 * 1024).fill(7);
  const part = new Uint8Array([9, 1, 2, 9]).subarray(1, 3);
  for (const [data, body] of [["", ""], ["é\n", "é\n"], [part, "\x01\x02"], [most, "\x07".repeat(most.length)]] as const) {
    const { fs, sent } = await files(() => ({ json: { bytes: Buffer.byteLength(body) } }));
    assert.equal(await fs.write("a b", data, { idempotencyKey: "k" }), undefined);
    const [request, ...more] = sent();
    assert.deepEqual([request!.method, request!.url.pathname, request!.url.searchParams.get("path"), request!.headers.get("idempotency-key"), more.length], ["POST", "/v2/sandboxes/s/files", "a b", "k", 0]);
    assert(request!.body.equals(Buffer.from(body)));
  }
  const { fs, sent } = await files(() => ({ bytes: most }));
  assert.deepEqual(await fs.read("a b"), most);
  assert.deepEqual(sent().map(r => [r.method, r.url.pathname, r.url.search]), [["GET", "/v2/sandboxes/s/files", "?path=a+b"]]);
});

test("a write that cannot be meant is refused before anything is sent", async () => {
  const { fs, sent } = await files(() => ({ json: { bytes: 1 } }));
  for (const path of ["", "/", ".", "..", "logs/", "/work/logs/.", "a/.."]) await assert.rejects(fs.write(path, "x"), { code: "invalid_request", field: "path" }, path);
  for (const data of [undefined, null, 7, [1], new ArrayBuffer(1), { length: 1 }]) await assert.rejects(fs.write("a", data as unknown as string), { code: "invalid_request", field: "data" });
  const large = new Uint8Array(1024 * 1024 + 1);
  await assert.rejects(fs.write("a", large, { idempotencyKey: "k" }), { code: "invalid_request", field: "idempotency_key", message: /Nothing was sent\.$/ });
  await assert.rejects(fs.write("a", large, { idempotencyKey: "" }), { code: "invalid_request", field: "idempotency_key" });
  // The types leave it out, but a variable can still bring one.
  await assert.rejects(fs.copyFromLocal("a", "b", { idempotencyKey: "k" } as object), { code: "invalid_request", field: "idempotency_key" });
  assert.equal(sent().length, 0);
  for (const path of [".env", "a/.env", "a..", "..."]) await fs.write(path, "x");
  assert.equal(sent().length, 4);
});

test("a write in one request that failed is not tried as a copy", async (t) => {
  clock(t);
  for (const [answer, expected] of [
    ["drop", { code: "no_answer", outcomeUnknown: true, idempotencyKey: "k" }],
    [refusal(503, "unavailable"), { code: "unavailable", outcomeUnknown: true, idempotencyKey: "k" }],
    [refusal(409, "file_refused"), { code: "file_refused", outcomeUnknown: undefined }],
    [refusal(413, "too_large"), { code: "too_large", outcomeUnknown: undefined }],
    [{ json: {} }, { code: "no_answer", outcomeUnknown: true, idempotencyKey: "k" }],
    [{ json: { bytes: 2 } }, { code: "no_answer", outcomeUnknown: true, idempotencyKey: "k" }],
  ] as [Reply, object][]) {
    const { fs, sent } = await files(() => answer);
    await assert.rejects(fs.write("a", "x", { idempotencyKey: "k" }), expected);
    assert.deepEqual([...new Set(sent().map(r => `${r.url.pathname} ${r.headers.get("idempotency-key")}`))], ["/v2/sandboxes/s/files k"]);
  }
});

test("a read says what is wrong with the path, and copies only what can be a larger file", async () => {
  const refused = refusal(409, "file_refused");
  for (const [stat, expected] of [
    [refusal(404, "path_not_found"), { code: "path_not_found" }],
    [{ json: { sandbox: "s", entry: entry("/work/a", "directory", 0) } }, { code: "file_refused", message: "a is not a file. Copy a folder with copyToLocal." }],
    [{ json: { sandbox: "s", entry: entry("/work/a", "other", 0) } }, { code: "file_refused" }],
  ] as [Reply, object][]) {
    const { fs, sent } = await files(body => body ? stat : refused);
    await assert.rejects(fs.read("a"), expected);
    assert.deepEqual(sent().map(r => r.json), [undefined, { op: "stat", path: "a" }]);
  }
  const { fs, sent } = await files(() => refusal(409, "wrong_state", { state: "paused" }));
  await assert.rejects(fs.read("a"), { code: "wrong_state", state: "paused" });
  assert.equal(sent().length, 1);
});

test("a change whose answer was lost keeps its key, and a read says that nothing changed", async (t) => {
  clock(t);
  let lost = 2;
  const { fs, sent } = await files(() => lost-- > 0 ? "drop" : { json: { sandbox: "s" } });
  await fs.rename("a", "b");
  assert.equal(sent().length, 3);
  assert.equal(new Set(sent().map(r => r.headers.get("idempotency-key") + r.body.toString())).size, 1);
  lost = Infinity;
  await assert.rejects(fs.remove("a", { idempotencyKey: "mine" }), { code: "no_answer", idempotencyKey: "mine", attempts: 6, message: /may or may not have been made/ });
  await assert.rejects(fs.stat("a"), { code: "no_answer", attempts: 6, message: "The connection to Heaven failed. Try again in a moment.", idempotencyKey: undefined });
});

test("a change that the sandbox did not confirm is not sent again", async () => {
  const { fs, sent } = await files(() => refusal(409, "outcome_unknown"));
  await assert.rejects(fs.edit("a", { oldText: "x", newText: "y" }, { idempotencyKey: "k" }), { code: "outcome_unknown", idempotencyKey: "k", attempts: 1 });
  assert.equal(sent().length, 1);
});

test("a missing path is not a missing sandbox", async () => {
  const { fs } = await files(body => refusal(404, body.path === "a" ? "path_not_found" : "not_found", { field: "path" }));
  await assert.rejects(fs.stat("a"), { code: "path_not_found", status: 404, field: "path" });
  await assert.rejects(fs.exists("b"), { code: "not_found", status: 404 });
});

test("a refusal keeps what this version of the SDK does not know", async () => {
  const { fs } = await files(() => refusal(409, "found_twice", { field: "old_text", matches: 2 }));
  await assert.rejects(fs.edit("a", { oldText: "x", newText: "y" }), (err: unknown) => {
    assert(err instanceof HeavenError);
    assert.deepEqual([err.code, err.status, err.field, err.attempts, err.details], ["found_twice", 409, "old_text", 1, { matches: 2 }]);
    assert(err.idempotencyKey);
    return true;
  });
});

test("an answer that leaves out what was asked for is not taken for no", async () => {
  for (const [call, missing] of [
    [fs => fs.exists("a"), "whether something is at the path"],
    [fs => fs.stat("a"), "what is at the path"],
    [fs => fs.list("a"), "what is there"],
    [fs => fs.edit("a", { oldText: "x", newText: "y" }), "the digest of the new content"],
  ] as [(fs: SandboxFs) => Promise<unknown>, string][]) {
    // An empty digest would take the guard off the next edit as well.
    for (const nothing of [{}, { exists: null, entry: null, entries: null, sha256: null }, { sha256: "" }, { sha256: digest.slice(1) }, { sha256: digest.toUpperCase() }, { sandbox: null, sha256: digest }]) {
      const { fs, sent } = await files(() => ({ json: { sandbox: "s", ...nothing } }));
      await assert.rejects(call(fs), (err: unknown) => err instanceof HeavenError && err.code === "no_answer" && err.message.startsWith(`Heaven's answer does not say ${missing}. `));
      assert.equal(sent().length, 1);
    }
  }
});
