// What a copy writes on this computer, whatever the sandbox sends.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { gzipSync } from "node:zlib";
import { header } from "../src/folder.ts";
import { clock, refusal, sandbox, serve } from "./server.ts";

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
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of (fs.readdirSync(dir, { recursive: true }) as string[]).sort()) {
    const at = path.join(dir, name), stats = fs.lstatSync(at);
    out[name] = stats.isSymbolicLink() ? "-> " + fs.readlinkSync(at) : (stats.mode & 0o777).toString(8) + (stats.isFile() ? " " + fs.readFileSync(at, "latin1") : "/");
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
