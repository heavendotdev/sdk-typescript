// What a copy writes on this computer, whatever the sandbox sends.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { header } from "../src/folder.ts";
import { HeavenError, type SandboxFs } from "../src/index.ts";
import { clock, refusal, sandbox, serve, type Reply } from "./server.ts";

type Item = [kind: "file" | "folder" | "link", name: string, content?: string];

/** A stream as a sandbox could make it, honest or not. */
function stream(items: Item[]): Buffer {
  const parts: Uint8Array[] = [];
  for (const [kind, name, content = ""] of items) {
    const data = Buffer.from(kind === "file" ? content : "");
    parts.push(header({ name, kind, mode: kind === "folder" ? 0o755 : 0o644, mtime: 1, size: data.length, target: kind === "link" ? content : "" }));
    parts.push(data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}

const CHUNK = 512 * 1024;

/** A sandbox that holds one stream. Every second answer is lost, after the sandbox acted on it. */
async function holding(content: Buffer, files: number) {
  let calls = 0;
  const received = new Map<number, Buffer>();
  const { heaven } = serve(r => {
    if (r.method === "GET") return sandbox("running");
    const { step, offset = 0, direction, digest } = r.json.transfer;
    const lost = calls++ % 2 === 0;
    if (step === "chunk" && direction === "unpack") received.set(offset, Buffer.from(r.json.data, "base64"));
    if (step === "commit" && direction === "unpack") content = Buffer.concat([...received].sort(([a], [b]) => a - b).map(([, part]) => part));
    if (lost) return "drop";
    if (step === "commit" && digest !== createHash("sha256").update(content).digest("hex")) return refusal(409, "file_refused");
    const data = direction === "pack" && step === "chunk" ? content.subarray(offset, offset + CHUNK) : Buffer.alloc(0);
    const end = offset + data.length;
    return { json: { run: "r", size: content.length, offset: end, data: data.toString("base64") || undefined, growing: step === "chunk" && end < content.length, files } };
  }, { maxRetries: 9 });
  return heaven.sandboxes.get("s");
}

function scratch(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "heaven-copy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Everything below a folder: links by where they lead, files by mode and content. */
function tree(dir: string, below = "", out: Record<string, string> = {}): Record<string, string> {
  // Recursive readdir follows directory links and counts their contents twice.
  for (const child of fs.readdirSync(path.join(dir, below)).sort()) {
    const name = path.join(below, child);
    const at = path.join(dir, name), stats = fs.lstatSync(at);
    out[name] = stats.isSymbolicLink() ? "-> " + fs.readlinkSync(at) : (stats.mode & 0o777).toString(8) + (stats.isFile() ? " " + fs.readFileSync(at, "latin1") : "/");
    if (stats.isDirectory()) tree(dir, name, out);
  }
  return out;
}

test("a folder comes back as it was, also when answers are lost", { skip: process.platform === "win32" }, async (t) => {
  clock(t);
  const dir = scratch(t), source = path.join(dir, "source"), target = path.join(dir, "target");
  const long = "n".repeat(120);
  fs.mkdirSync(path.join(source, "empty"), { recursive: true });
  fs.mkdirSync(path.join(source, long));
  fs.writeFileSync(path.join(source, long, "é"), "deep", { mode: 0o755 });
  fs.writeFileSync(path.join(source, "zero"), "");
  fs.writeFileSync(path.join(source, "big"), Buffer.from(Array.from({ length: 2_000_000 }, (_, i) => (i * i * 31) >> 7)));
  fs.symlinkSync("/etc/passwd", path.join(source, "link"));
  fs.chmodSync(path.join(source, "empty"), 0o500);
  const before1970 = new Date(-5500);
  fs.utimesSync(path.join(source, "zero"), before1970, before1970);
  const box = await holding(Buffer.alloc(0), 4);
  assert.deepEqual(await box.upload(source, "app"), { files: 4, skipped: [], changed: [] });
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, "mine"), "stays");
  assert.deepEqual(await box.download("app", target), { files: 4, skipped: [], changed: [] });
  assert.equal(fs.statSync(path.join(target, "zero")).mtimeMs, -5500);
  assert.equal(tree(target).mine!.split(" ")[1], "stays");
  fs.rmSync(path.join(target, "mine"));
  assert.deepEqual(tree(target), tree(source));
  assert.deepEqual(fs.readdirSync(dir).sort(), ["source", "target"]);
  fs.chmodSync(path.join(source, "empty"), 0o700);
});

interface Shared {
  name: string;
  here: [name: string, content: string][];
  sent: [name: string, content: string][];
  alike: [string, string];
  together: Result;
  apart: Result;
}
interface Result {
  files: number;
  skipped: string[];
  holds: Record<string, string>;
}

// The cases of contract.json that all SDKs share. The disk under the test says which result is right.
test("names that meet on this disk leave the first and name the others", { skip: process.platform === "win32" }, async (t) => {
  clock(t);
  const { folders } = JSON.parse(fs.readFileSync(new URL("./contract.json", import.meta.url), "utf8")) as { folders: Shared[] };
  assert(folders.length);
  for (const { name, here, sent, alike, together, apart } of folders) {
    const probe = scratch(t), target = scratch(t);
    fs.writeFileSync(path.join(probe, alike[0]), "");
    const want = fs.lstatSync(path.join(probe, alike[1]), { throwIfNoEntry: false }) ? together : apart;
    for (const [name, content] of here) fs.writeFileSync(path.join(target, name), content);
    const items = sent.map(([name, content]): Item => content === "/" ? ["folder", name] : content.startsWith("-> ") ? ["link", name, content.slice(3)] : ["file", name, content]);
    const box = await holding(stream([["folder", "."], ...items]), items.filter(([kind]) => kind !== "folder").length);
    assert.deepEqual(await box.download("app", target), { files: want.files, skipped: want.skipped, changed: [] }, name);
    for (const [below, content] of Object.entries(want.holds)) {
      const at = path.join(target, below), stats = fs.lstatSync(at);
      assert.equal(stats.isSymbolicLink() ? "-> " + fs.readlinkSync(at) : stats.isDirectory() ? "/" : fs.readFileSync(at, "utf8"), content, `${name}: ${below}`);
    }
    assert.equal(Object.keys(tree(target)).length, Object.keys(want.holds).length, name);
  }
});

test("nothing is written outside the target, whatever the stream and the links in it say", { skip: process.platform === "win32" }, async (t) => {
  clock(t);
  const refused: [string, Item[]][] = [
    ["a way up", [["folder", "."], ["file", "../evil", "x"]]],
    ["a way up from below", [["folder", "."], ["folder", "a"], ["file", "a/../../evil", "x"]]],
    ["a name of its own", [["folder", "."], ["file", "/tmp/evil", "x"]]],
    ["a file through a link of the stream", [["folder", "."], ["link", "a", "../outside"], ["file", "a/evil", "x"]]],
    ["a name that turns into a link", [["folder", "."], ["folder", "a"], ["link", "a", "../outside"], ["file", "a/evil", "x"]]],
    ["a link as the target itself", [["link", ".", "outside"]]],
    ["a link where a folder has files", [["folder", "."], ["file", "new", "x"], ["link", "full", "../outside"]]],
    ["fewer files than were promised", [["folder", "."], ["file", "new", "x"], ["folder", "b"]]],
  ];
  for (const [what, items] of refused) {
    const dir = scratch(t), target = path.join(dir, "target");
    fs.mkdirSync(path.join(dir, "outside"));
    fs.mkdirSync(path.join(target, "full"), { recursive: true });
    fs.writeFileSync(path.join(target, "full", "mine"), "x");
    const before = tree(dir);
    const files = items.filter(([kind]) => kind !== "folder").length + Number(what.startsWith("fewer"));
    await assert.rejects((await holding(stream(items), files)).download("app", target), { code: "file_refused" }, what);
    assert.deepEqual(tree(dir), before, what);
  }

  // Links that are in the target already are replaced, not followed.
  const dir = scratch(t), target = path.join(dir, "target");
  fs.mkdirSync(path.join(dir, "outside"));
  fs.writeFileSync(path.join(dir, "outside", "kept"), "x");
  fs.mkdirSync(target);
  fs.symlinkSync("../outside", path.join(target, "a"));
  fs.symlinkSync("../outside/kept", path.join(target, "b"));
  const items: Item[] = [["folder", "."], ["folder", "a"], ["file", "a/kept", "new"], ["file", "b", "new"], ["link", "c", "../outside/kept"]];
  await (await holding(stream(items), 3)).download("app", target);
  assert.deepEqual(tree(path.join(dir, "outside")), { kept: tree(path.join(dir, "outside")).kept });
  assert.match(tree(dir)["outside/kept"]!, / x$/);
  assert.deepEqual(tree(target), { a: "755/", "a/kept": "644 new", b: "644 new", c: "-> ../outside/kept" });
});

/** Bytes that hardly get smaller, and that no repeated or swapped chunk leaves the same. */
function noise(size: number): Uint8Array {
  const data = new Uint8Array(size);
  for (let i = 0, x = 1; i < size; i++) data[i] = (x = (x * 48271) % 2147483647) >> 8;
  return data;
}

/**
 * A sandbox with one file that is too large for one request, as `content`, and
 * the names of the steps that it was asked for. `answer` can answer one itself.
 */
function large(content: Buffer, answer: (step: string, n: number) => Reply | undefined = () => undefined) {
  const received = new Map<number, Buffer>(), steps: string[] = [], count: Record<string, number> = {};
  const { heaven, seen } = serve(r => {
    if (r.url.pathname === "/v2/sandboxes/s") return sandbox("running");
    const { step = r.json?.op ?? r.method, offset = 0, direction, digest } = r.json?.transfer ?? {};
    steps.push(step);
    const mine = answer(step, count[step] = (count[step] ?? 0) + 1);
    if (step === "start") received.clear();
    if (step === "chunk" && direction === "unpack") received.set(offset, Buffer.from(r.json.data, "base64"));
    if (mine) return mine;
    if (step === "GET") return refusal(409, "file_refused");
    if (step === "stat" && r.json.path === ".") return { json: { sandbox: "s", entry: { path: "/work", kind: "directory", size: 0 } } };
    if (step === "stat") return content.length ? { json: { sandbox: "s", entry: { path: "/work/a", kind: "file", size: 3 } } } : refusal(404, "path_not_found");
    if (step === "commit" && direction === "unpack") content = Buffer.concat([...received].sort(([a], [b]) => a - b).map(([, part]) => part));
    if (step === "commit" && digest !== createHash("sha256").update(content).digest("hex")) return refusal(409, "file_refused");
    const data = direction === "pack" && step === "chunk" ? content.subarray(offset, offset + CHUNK) : Buffer.alloc(0);
    const end = offset + data.length;
    return { json: { run: "r", size: content.length, offset: end, data: data.toString("base64") || undefined, growing: step === "chunk" && end < content.length, files: 1 } };
  });
  const box = heaven.sandboxes.get("s");
  return { box, fs: box.then(box => box.fs), steps, seen, content: () => content };
}

test("a file of more than 1 MiB goes both ways as a copy, also when answers are lost", async (t) => {
  clock(t);
  const data = noise(3 * 1024 * 1024 + 5);
  const server = large(Buffer.alloc(0), (step, n) => n % 2 && step !== "GET" ? "drop" : undefined);
  const fs = await server.fs;
  await fs.write("a", data);
  assert(!server.seen.some(r => r.url.pathname.endsWith("/files"))); // Never in one request.
  const tar = gunzipSync(server.content());
  assert.deepEqual(tar.subarray(0, -1024).length % 512, 0);
  assert(tar.subarray(1536, 1536 + data.length).equals(data));
  assert.equal(tar.subarray(1024 + 100, 1024 + 107).toString(), "0000600"); // As after a small write.
  assert.deepEqual(Buffer.compare(await fs.read("a"), data), 0);
  assert.deepEqual([...new Set(server.seen.flatMap(r => r.json?.transfer?.path ?? []))], ["/work/a"]);
  // Text counts by its bytes.
  server.seen.length = 0;
  await fs.write("a", "é".repeat(512 * 1024 + 1));
  assert(server.seen.some(r => r.json.transfer?.step === "commit"));
  assert.equal(new TextDecoder().decode(await fs.read("a")), "é".repeat(512 * 1024 + 1));
});

test("no chunk goes further past a late one than the sandbox takes it", async (t) => {
  const WINDOW = 16 * CHUNK, arrived = new Map<number, Buffer>();
  let size = 0, farthest = 0, full = () => {};
  const waiting = new Promise<void>(resolve => { full = resolve; });
  const { heaven } = serve(async r => {
    if (r.method === "GET") return sandbox("running");
    const { step, offset = 0, digest } = r.json.transfer;
    const data = Buffer.from(r.json.data ?? "", "base64"), end = offset + data.length;
    if (step === "chunk") {
      if (offset === 0) {
        await waiting;
        await new Promise(resolve => setTimeout(resolve, 300)); // for one more to come, if any does
      }
      farthest = Math.max(farthest, offset - size);
      if (offset === WINDOW) full();
      if (offset > size + WINDOW) return refusal(409, "file_refused");
      arrived.set(offset, data);
      while (arrived.has(size)) size += arrived.get(size)!.length;
    }
    const whole = () => Buffer.concat([...arrived].sort(([a], [b]) => a - b).map(([, part]) => part));
    if (step === "commit" && digest !== createHash("sha256").update(whole()).digest("hex")) return refusal(409, "file_refused");
    return { json: { run: "r", size: end, offset: end, growing: step === "chunk", files: 1 } };
  });
  const local = path.join(scratch(t), "big");
  fs.writeFileSync(local, noise(40 * CHUNK));
  const box = await heaven.sandboxes.get("s");
  await box.fs.copyFromLocal(local, "a");
  assert.equal(farthest, WINDOW);
});

test("a large write that failed is dropped, says whether it can have been made and is not tried in another way", async (t) => {
  clock(t);
  const data = noise(2 * 1024 * 1024);
  for (const [at, answer, expected] of [
    ["commit", refusal(503, "unavailable"), { code: "outcome_unknown", outcomeUnknown: true, message: /Look at the path before you write it again\.$/ }],
    ["commit", "drop", { code: "outcome_unknown", outcomeUnknown: true }],
    ["commit", refusal(409, "file_refused"), { code: "file_refused", outcomeUnknown: undefined }],
    ["chunk", refusal(409, "file_refused"), { code: "file_refused", outcomeUnknown: undefined }],
    ["start", refusal(409, "sandbox_outdated"), { code: "sandbox_outdated", outcomeUnknown: undefined }],
  ] as [string, Reply, object][]) {
    const server = large(Buffer.alloc(0), step => step === at ? answer : undefined);
    const fs = await server.fs;
    // The next try would be refused with a key, so the error has none.
    await assert.rejects(fs.write("a", data), { ...expected, idempotencyKey: undefined }, at);
    assert.equal(server.steps.filter(step => step === "abort").length, at === "start" ? 0 : 1, at);
    assert.deepEqual([...new Set(server.seen.slice(1).map(r => r.url.pathname))], ["/v2/sandboxes/s/fs", "/v2/sandboxes/s/transfer"]);
    assert.equal(new Set(server.seen.flatMap(r => r.json?.transfer?.id ?? [])).size, 1);
  }
  const abort = new AbortController(), reason = new Error("enough");
  const stopped = large(Buffer.alloc(0), step => step === "chunk" ? (setImmediate(() => abort.abort(reason)), "hang") : undefined);
  await assert.rejects((await stopped.fs).write("a", data, { signal: abort.signal }), reason);
  assert.equal(stopped.steps.at(-1), "abort");
  assert(!stopped.steps.includes("commit"));
});

test("a copy that the sandbox was still putting in place may be there, whatever is answered next", { skip: process.platform === "win32" }, async (t) => {
  clock(t);
  const dir = scratch(t), local = path.join(dir, "a");
  fs.writeFileSync(local, "content");
  const growing = { json: { run: "r", size: 0, offset: 0, growing: true } };
  const calls: Record<string, [(server: ReturnType<typeof large>) => Promise<unknown>, boolean]> = {
    write: [async server => (await server.fs).write("a", noise(1024 * 1024 + 1)), true],
    copyFromLocal: [async server => (await server.fs).copyFromLocal(local, "a"), false],
    upload: [async server => (await server.box).upload(local, "a"), false],
  };
  for (const [name, [call, written]] of Object.entries(calls)) {
    for (const [last, code] of [[refusal(409, "wrong_state", { state: "paused" }), "wrong_state"], [refusal(409, "file_refused"), "file_refused"], [refusal(503, "unavailable"), "unavailable"]] as const) {
      const server = large(Buffer.alloc(0), (step, n) => step === "commit" ? (n < 3 ? growing : last) : undefined);
      await assert.rejects(call(server), (err: unknown) => {
        assert(err instanceof HeavenError);
        assert.deepEqual([err.code, err.outcomeUnknown, err.idempotencyKey], [written ? "outcome_unknown" : code, true, undefined], name);
        assert.match(err.message, written ? /Look at the path before you write it again\.$/ : /look at the path before you copy it again\.$/);
        assert.doesNotMatch(err.message, /safe to do the same/);
        assert(err.cause instanceof HeavenError);
        return true;
      });
      // It is neither sent again nor tried in another way.
      assert.equal(new Set(server.seen.flatMap(r => r.json?.transfer?.id ?? [])).size, 1, name);
      assert(!server.seen.some(r => r.url.pathname.endsWith("/files")));
    }
    // One that ends well is asked for until then, and not dropped afterwards.
    const server = large(Buffer.alloc(0), (step, n) => step === "commit" && n < 3 ? growing : undefined);
    await call(server);
    assert.deepEqual(server.steps.slice(-3), ["commit", "commit", "commit"], name);
  }
});

test("a file that changed or says a wrong size is never returned cut off", async (t) => {
  clock(t);
  const changed = (step: string): Reply | undefined => step === "GET" ? refusal(409, "file_refused", { limit: 7 })
    : step === "commit" ? { json: { run: "r", size: 1, offset: 0, files: 1, changed: ["."] } } : undefined;
  // A file in /proc says that it is empty, so its copy ends after a byte.
  for (const cut of ["x", "", "x".repeat(1024 * 1024)]) {
    const server = large(stream([["file", ".", cut]]), changed);
    await assert.rejects((await server.fs).read("a"), { code: "file_refused", limit: 7, message: "Refused with file_refused." });
    assert(!server.steps.includes("abort"));
  }
  // A larger one is as long as it was when the copy began.
  const whole = "x".repeat(1024 * 1024 + 1);
  assert(Buffer.from(whole).equals(await (await large(stream([["file", ".", whole]]), changed).fs).read("a")));
  // One that got smaller, and stayed so, is whole.
  assert.equal(Buffer.from(await (await large(stream([["file", ".", "small"]])).fs).read("a")).toString(), "small");
});

test("a large write goes where a small one would, and never through a link, into a missing folder or over a folder", async (t) => {
  clock(t);
  const data = noise(1024 * 1024 + 1);
  const there = (at: string, kind: string) => ({ json: { sandbox: "s", entry: { path: at, kind, size: 0 } } });
  /** What stat says of each path, and nothing of the others. */
  const looking = async (known: Record<string, Reply>, target: string) => {
    let server: ReturnType<typeof large>;
    server = large(Buffer.alloc(0), step => step === "stat" ? known[server.seen.at(-1)!.json.path] ?? refusal(404, "path_not_found") : undefined);
    const error = await (await server.fs).write(target, data).then(() => undefined, (err: unknown) => err);
    return { error, looked: server.seen.flatMap(r => r.json?.op ? r.json.path : []), wrote: [...new Set(server.seen.flatMap(r => r.json?.transfer?.path ?? []))] };
  };
  for (const [target, known, wrote] of [
    ["a", { a: there("/work/a", "file") }, "/work/a"],
    ["new", { ".": there("/work", "directory") }, "/work/new"],
    ["/new", { "/": there("/", "directory") }, "/new"],
    ["/etc/app/new", { "/etc/app/": there("/etc/app", "directory") }, "/etc/app/new"],
    // The sandbox says where ".." leads after a link. A copy would only shorten the text.
    ["link/../a", { "link/../a": there("/srv/a", "file") }, "/srv/a"],
    ["link/../new", { "link/../": there("/srv", "directory") }, "/srv/new"],
  ] as [string, Record<string, Reply>, string][]) {
    assert.deepEqual(await looking(known, target), { error: undefined, looked: [...new Set([target, ...Object.keys(known)])], wrote: [wrote] }, target);
  }
  for (const [target, known, expected] of [
    ["a", { a: there("/work/a", "symlink") }, { code: "file_refused", field: "path", message: /^a is a link, .* Nothing was written\.$/ }],
    ["a", { a: there("/work/a", "directory") }, { code: "file_refused", message: "a is not a file. Nothing was written." }],
    ["a", { a: there("/work/a", "other") }, { code: "file_refused" }],
    ["b/a", {}, { code: "path_not_found", field: "path", message: "The folder of b/a does not exist. Nothing was written." }],
    ["a", { a: refusal(409, "sandbox_outdated") }, { code: "sandbox_outdated" }],
    ["f/a", { "f/a": refusal(409, "not_a_directory") }, { code: "not_a_directory" }],
  ] as [string, Record<string, Reply>, object][]) {
    const { error, wrote } = await looking(known, target);
    await assert.rejects(Promise.reject(error), expected, target);
    assert.deepEqual(wrote, []);
  }
});

test("a large read returns one whole file or nothing", async (t) => {
  clock(t);
  const file = Buffer.from(noise(2 * 1024 * 1024)).toString("latin1");
  const one = stream([["file", ".", file]]);
  const cases: [string, Buffer, ((step: string, n: number) => Reply | undefined) | undefined, object][] = [
    ["a link to a folder", stream([["folder", "."], ["file", "a", file]]), undefined, { code: "file_refused", message: "/work/a is not a file. Copy a folder with copyToLocal." }],
    ["two files", stream([["file", ".", file], ["file", "b", "x"]]), undefined, { code: "file_refused" }],
    ["no file", gzipSync(Buffer.alloc(1024)), undefined, { code: "file_refused", message: "The copy is not complete." }],
    ["another digest", one, step => step === "commit" ? refusal(409, "file_refused") : undefined, { code: "file_refused" }],
    ["a refusal on the way", one, (step, n) => step === "chunk" && n > 2 ? refusal(409, "file_refused", { state: "late" }) : undefined, { code: "file_refused", state: "late" }],
    ["a stream that was cut", one.subarray(0, -CHUNK), undefined, { name: "HeavenError", code: "file_refused", message: "The copy is damaged." }],
    ["a stream that is none", Buffer.from("no gzip"), undefined, { name: "HeavenError", code: "file_refused", message: "The copy is damaged." }],
    ["a size that nothing holds", gzipSync(Buffer.concat([header({ name: ".", kind: "file", mode: 0o600, mtime: 1, size: 2 ** 52, target: "" }), Buffer.alloc(4096)])), undefined, { code: "too_large" }],
  ];
  for (const [what, content, answer, expected] of cases) {
    const server = large(content, answer);
    await assert.rejects((await server.fs).read("a"), expected, what);
    // Once the sandbox has ended the copy, there is nothing left to drop.
    assert.equal(server.steps.filter(step => step === "abort").length, what === "no file" ? 0 : 1, what);
  }
  assert(Buffer.from(file).equals(await (await large(one).fs).read("a")));
});

test("box.fs copies as upload and download do", { skip: process.platform === "win32" }, async (t) => {
  clock(t);
  const dir = scratch(t), source = path.join(dir, "source");
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, "run.sh"), "echo", { mode: 0o755 });
  fs.symlinkSync("run.sh", path.join(source, "link"));
  const files: SandboxFs = (await holding(Buffer.alloc(0), 2)).fs;
  assert.deepEqual(await files.copyFromLocal(source, "app"), { files: 2, skipped: [], changed: [] });
  assert.deepEqual(await files.copyToLocal("app", path.join(dir, "target")), { files: 2, skipped: [], changed: [] });
  assert.deepEqual(tree(path.join(dir, "target")), tree(source));
  // A stream that was cut leaves nothing here, and is an error of the SDK.
  const cut = (await holding(stream([["file", ".", "x".repeat(4096)]]).subarray(0, -12), 1)).fs;
  await assert.rejects(cut.copyToLocal("a", path.join(dir, "cut")), { name: "HeavenError", code: "file_refused", message: "The copy is damaged." });
  // A file never takes the place of a folder, also of an empty one.
  fs.mkdirSync(path.join(dir, "empty"));
  await assert.rejects((await holding(stream([["file", ".", "x"]]), 1)).fs.copyToLocal("a", path.join(dir, "empty")), { code: "file_refused" });
  assert.deepEqual(fs.readdirSync(dir).sort(), ["empty", "source", "target"]);
  assert(fs.statSync(path.join(dir, "empty")).isDirectory());
});
