// A folder as a sandbox sends it. go-folder.go writes go-folder.tar.gz the
// way the sandbox packs a folder, with Go's archive/tar. Go writes a header
// without PAX records when it can: then an ASCII name longer than 100
// bytes, of an entry whose time is whole seconds, is split between the
// USTAR prefix and name fields. Other long, non-ASCII or sub-second entries
// get PAX records. Only the public API is used, so the installed package
// runs this test too.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { gzipSync } from "node:zlib";
import { refusal, sandbox, serve } from "./server.ts";

const a = "a".repeat(60) + "/" + "b".repeat(60), c = "c".repeat(60) + "/" + "d".repeat(60);
const g = "g".repeat(100) + "/" + "h".repeat(100), j = "j".repeat(90);

/** The tree that was packed: links by where they lead, files by mode and content. */
const PACKED: Record<string, string> = {
  [a.slice(0, 60)]: "755/",
  [a]: "755/",
  [`${a}/${"e".repeat(99)}`]: "644 long name part", // prefix 121 bytes, name 99
  [`${a}/link`]: "-> same.txt", // a link split for USTAR
  [`${a}/same.txt`]: "644 under a",
  [c.slice(0, 60)]: "755/",
  [c]: "755/",
  [`${c}/same.txt`]: "755 under c", // the same name under another long path
  ["f".repeat(100)]: "644 exactly 100", // the whole name field, without a prefix
  [g.slice(0, 100)]: "755/",
  [g]: "755/", // prefix and name 100 bytes each
  [`${g}/${"i".repeat(60)}`]: "644 pax long", // too long to split: PAX
  [j]: "755/",
  [`${j}/éééééé.txt`]: "644 pax unicode", // not ASCII: PAX
  longlink: `-> ../${"k".repeat(120)}`,
  "short.txt": "644 short",
  sub: "755/",
  "sub/precise.txt": "600 precise", // sub-second time: PAX
};
const FILES = 10;
const WHOLE = 1_700_000_000_000;

function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of (fs.readdirSync(dir, { recursive: true }) as string[]).sort()) {
    const at = path.join(dir, name), stats = fs.lstatSync(at);
    out[name] = stats.isSymbolicLink() ? "-> " + fs.readlinkSync(at) : (stats.mode & 0o777).toString(8) + (stats.isFile() ? " " + fs.readFileSync(at, "utf8") : "/");
  }
  return out;
}

/** A sandbox that sends `content`, which holds `files` files and links, and keeps what is sent to it. */
function holding(content: Buffer, files = FILES) {
  const received = new Map<number, Buffer>();
  const { heaven } = serve(r => {
    if (r.method === "GET") return sandbox("running");
    const { step, offset = 0, direction, digest } = r.json.transfer;
    if (step === "chunk" && direction === "unpack") received.set(offset, Buffer.from(r.json.data, "base64"));
    if (step === "commit" && direction === "unpack") content = Buffer.concat([...received].sort(([x], [y]) => x - y).map(([, part]) => part));
    if (step === "commit" && digest !== createHash("sha256").update(content).digest("hex")) return refusal(409, "file_refused");
    const data = direction === "pack" && step === "chunk" ? content.subarray(offset, offset + 512 * 1024) : Buffer.alloc(0);
    const end = offset + data.length;
    return { json: { run: "r", size: content.length, offset: end, data: data.toString("base64") || undefined, growing: step === "chunk" && end < content.length, files } };
  });
  return { box: heaven.sandboxes.get("s"), sent: () => content };
}

function scratch(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "heaven-go-folder-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a folder from the sandbox's Go code keeps every name, also those split for USTAR", { skip: process.platform === "win32" }, async (t) => {
  const dir = scratch(t), first = path.join(dir, "first"), again = path.join(dir, "again");
  const fixture = fs.readFileSync(new URL("go-folder.tar.gz", import.meta.url));
  assert.deepEqual(await (await holding(fixture).box).download("app", first), { files: FILES, skipped: [], changed: [] });
  assert.deepEqual(tree(first), PACKED);
  for (const name of [a, `${a}/same.txt`, `${c}/same.txt`, `${g}/${"i".repeat(60)}`, "short.txt"]) {
    assert.equal(fs.statSync(path.join(first, name)).mtimeMs, WHOLE, name);
  }
  assert(Math.abs(fs.statSync(path.join(first, "sub/precise.txt")).mtimeMs - (WHOLE + 123.456)) < 1);

  // And back: what this SDK sends unpacks to the same tree.
  const sandbox = holding(Buffer.alloc(0));
  assert.deepEqual(await (await sandbox.box).upload(first, "app"), { files: FILES, skipped: [], changed: [] });
  assert.deepEqual(await (await holding(sandbox.sent()).box).download("app", again), { files: FILES, skipped: [], changed: [] });
  assert.deepEqual(tree(again), PACKED);
});

/** One entry as another tar writer could make it, with its name split at `prefix`. */
function entry(type: string, name: string, { prefix = "", magic = "ustar\u000000", content = "", pax = "" } = {}): Buffer {
  const block = (type: string, name: string, size: number, prefix = "") => {
    const b = Buffer.alloc(512);
    const octal = (at: number, width: number, value: number) => b.write(value.toString(8).padStart(width - 1, "0") + "\0", at, "latin1");
    b.write(name, 0, "latin1");
    octal(100, 8, type === "5" ? 0o755 : 0o644);
    octal(108, 8, 0);
    octal(116, 8, 0);
    octal(124, 12, size);
    octal(136, 12, WHOLE / 1000);
    b.write(type, 156, "latin1");
    b.write(magic, 257, "latin1");
    b.write(prefix, 345, "latin1");
    b.write(" ".repeat(8), 148, "latin1");
    b.write(b.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\0 ", 148, "latin1");
    return b;
  };
  const padding = (size: number) => Buffer.alloc((512 - size % 512) % 512);
  const parts: Buffer[] = [];
  if (pax) {
    const record = (n: number): string => { const line = `${n} path=${pax}\n`; return line.length === n ? line : record(line.length); };
    const body = Buffer.from(record(pax.length + 8));
    parts.push(block("x", "PaxHeaders", body.length), body, padding(body.length));
  }
  parts.push(block(type, name, content.length, prefix), Buffer.from(content), padding(content.length));
  return Buffer.concat(parts);
}

test("a GNU header keeps its times where USTAR has the prefix, a PAX path comes first, and a prefix leads nowhere outside", { skip: process.platform === "win32" }, async (t) => {
  const end = Buffer.alloc(1024);
  const gnu = Buffer.alloc(24, "0"); // atime and ctime, in octal
  const kept = gzipSync(Buffer.concat([
    entry("5", "."),
    entry("0", "gnu.txt", { magic: "ustar  \0", prefix: gnu.toString(), content: "gnu" }),
    entry("5", "pax"),
    entry("0", "name.txt", { prefix: "ignored", pax: "pax/wins.txt", content: "pax" }),
    entry("5", "deep"),
    entry("0", "x".repeat(100), { prefix: "deep", content: "deep" }),
    end,
  ]));
  const dir = scratch(t), target = path.join(dir, "target");
  assert.deepEqual(await (await holding(kept, 3).box).download("app", target), { files: 3, skipped: [], changed: [] });
  assert.deepEqual(tree(target), { deep: "755/", [`deep/${"x".repeat(100)}`]: "644 deep", "gnu.txt": "644 gnu", pax: "755/", "pax/wins.txt": "644 pax" });

  const escapes: [what: string, prefix: string, name: string][] = [["a way up", "..", "evil"], ["a way up from below", "deep/../..", "evil"], ["a name of its own", "/tmp", "evil"]];
  for (const [what, prefix, name] of escapes) {
    const dir = scratch(t), target = path.join(dir, "target");
    fs.mkdirSync(path.join(dir, "outside"));
    const before = tree(dir);
    const evil = gzipSync(Buffer.concat([entry("5", "."), entry("5", "deep"), entry("0", name, { prefix, content: "x" }), end]));
    await assert.rejects((await holding(evil, 1).box).download("app", target), { code: "file_refused", message: `${prefix}/${name} is not valid in a folder copy.` }, what);
    assert.deepEqual(tree(dir), before, what);
  }
});
