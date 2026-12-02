// Uploads and downloads against a loopback stand-in that moves files as
// the lobby's /v1/computer/exec does (internal/lobby/remote_files.go): an
// upload is the request body, answered {path, bytes} once whole; a
// download is the file's bytes, and one the host cut short ends without
// its last chunk, never as a whole file.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile, chmod } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { DownloadCutError, Heaven, HeavenError } from "../src/index.ts";

type Step = "drop" | "lose_answer" | "cut_upload" | "cut_download" | "proxy_502";

interface Seen {
  method: string;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
}

let files: Map<string, Buffer>;
let seen: Seen[];
let script: Step[];
let heaven: Heaven;
let close: () => Promise<void>;

beforeEach(async () => {
  files = new Map();
  seen = [];
  script = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://lobby");
    seen.push({ method: req.method!, query: url.searchParams, headers: req.headers });
    const step = script.shift();
    if (step === "drop") return req.socket.destroy(); // the connection breaks as the request arrives
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json", "Heaven-Request-Id": "req-files" });
      res.end(JSON.stringify(body));
    };
    const refuse = (status: number, kind: string, message: string) => json(status, { version: 1, error: { kind, message } });
    if (step === "proxy_502") {
      res.writeHead(502, { "Content-Type": "text/html" });
      return res.end("<html>bad gateway</html>");
    }
    const q = url.searchParams;
    if (q.get("computer") === "missing") return refuse(404, "not_found", `No Computer named ${q.get("computer")}.`);
    if (req.method === "POST") {
      const path = q.get("upload")!;
      if (path.startsWith("/root/")) return refuse(403, "denied", `Could not write ${path}: permission denied.`);
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(c as Buffer);
        if (step === "cut_upload") return req.socket.destroy(); // some of the body, then the connection breaks
      }
      if (step === "lose_answer") return req.socket.destroy(); // whole, but the answer never arrives
      const body = Buffer.concat(chunks);
      files.set(path, body);
      return json(200, { version: 1, data: { path, bytes: body.length } });
    }
    const data = files.get(q.get("download")!);
    if (!data) return refuse(404, "not_found", `Could not read ${q.get("download")}: no such file or directory.`);
    res.writeHead(200, { "Content-Type": "application/octet-stream" });
    const half = data.subarray(0, data.length >> 1);
    if (step === "cut_download") {
      return res.write(half, () => setTimeout(() => res.socket?.destroy(), 20)); // the host stopped: no last chunk
    }
    res.write(half);
    res.end(data.subarray(half.length));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  heaven = new Heaven({ apiKey: "heaven1.test", baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  close = () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve())));
});
afterEach(() => close());

// Every byte value, 75 KiB.
const BINARY = new Uint8Array(256 * 300).map((_, i) => i & 255);

async function bytesOf(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  return Buffer.from(await new Response(stream).arrayBuffer());
}

function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    pull(c) {
      const next = chunks.shift();
      if (next) c.enqueue(next);
      else c.close();
    },
  });
}

async function rejects<T extends Error>(p: Promise<unknown>, type: new (...a: any[]) => T): Promise<T> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof type, `${err} is not a ${type.name}`);
    return err;
  }
  assert.fail(`expected a ${type.name}`);
}

describe("files", () => {
  test("binary and empty files go up and come back whole", async () => {
    const up = await heaven.files.upload("my-site", "/srv/blob", BINARY, { mode: 0o640 });
    assert.deepEqual(up, { path: "/srv/blob", bytes: BINARY.length });
    const req = seen.at(-1)!;
    assert.deepEqual(Object.fromEntries(req.query), { computer: "my-site", upload: "/srv/blob", mode: "0640" });
    assert.equal(req.headers["content-type"], "application/octet-stream");
    assert.equal(req.headers.authorization, "Bearer heaven1.test");
    assert.equal(req.headers["idempotency-key"], undefined);

    assert.deepEqual(await bytesOf(await heaven.files.download("my-site", "/srv/blob")), Buffer.from(BINARY));
    assert.deepEqual(Object.fromEntries(seen.at(-1)!.query), { computer: "my-site", download: "/srv/blob" });

    assert.equal((await heaven.files.upload("my-site", "/srv/empty", new Uint8Array())).bytes, 0);
    assert.equal((await bytesOf(await heaven.files.download("my-site", "/srv/empty"))).length, 0);
    assert.equal((await heaven.files.upload("my-site", "/etc/app.conf", "port = 8080\n")).bytes, 12);
  });

  test("local files stream both ways, and no part file is left", async () => {
    const dir = await mkdtemp(join(tmpdir(), "heaven-files-"));
    try {
      await writeFile(join(dir, "app.tar"), BINARY);
      await heaven.files.uploadFile("my-site", join(dir, "app.tar"), "/srv/app.tar", { mode: "0600" });
      assert.deepEqual(files.get("/srv/app.tar"), Buffer.from(BINARY));
      assert.equal(await heaven.files.downloadFile("my-site", "/srv/app.tar", join(dir, "copy.tar")), BINARY.length);
      assert.deepEqual(await readFile(join(dir, "copy.tar")), Buffer.from(BINARY));
      assert.deepEqual((await readdir(dir)).sort(), ["app.tar", "copy.tar"]);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  test("a stream is read once, as it is sent", async () => {
    await heaven.files.upload("my-site", "/srv/streamed", streamOf(BINARY, BINARY, BINARY));
    assert.equal(files.get("/srv/streamed")!.length, BINARY.length * 3);
  });

  test("a refusal is Heaven's error, sent once", async () => {
    const e = await rejects(heaven.files.upload("missing", "/srv/x", BINARY), HeavenError);
    assert.deepEqual([e.kind, e.status, e.requestId], ["not_found", 404, "req-files"]);
    assert.equal((await rejects(heaven.files.upload("my-site", "/root/x", "data"), HeavenError)).kind, "denied");
    assert.equal((await rejects(heaven.files.download("my-site", "/srv/none"), HeavenError)).kind, "not_found");
    assert.equal(seen.length, 3);
  });

  test("an upload whose answer is lost is sent again when its source can be read again", async () => {
    script = ["lose_answer"];
    assert.equal((await heaven.files.upload("my-site", "/srv/again", BINARY)).bytes, BINARY.length);
    assert.deepEqual(files.get("/srv/again"), Buffer.from(BINARY));
    assert.equal(seen.length, 2);
  });

  test("a stream whose answer is lost is unknown, and never sent again", async () => {
    script = ["lose_answer"];
    const e = await rejects(heaven.files.upload("my-site", "/srv/once", streamOf(BINARY)), HeavenError);
    assert.equal(e.kind, "unknown");
    assert.match(e.message, /sent whole/);
    assert.equal(seen.length, 1);
  });

  test("a stream read before its connection broke is never sent again", async () => {
    files.set("/srv/kept", Buffer.from("old"));
    script = ["drop"];
    async function* slow() {
      await new Promise((resolve) => setTimeout(resolve, 200));
      yield BINARY;
    }
    await rejects(heaven.files.upload("my-site", "/srv/kept", slow()), HeavenError);
    assert.deepEqual(files.get("/srv/kept"), Buffer.from("old"));
    assert.equal(seen.length, 1);
  });

  test("a stream never read, because the connection failed, is sent again whole", async () => {
    // A port with nothing listening until after the first try.
    const late = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ version: 1, data: { path: "/srv/late", bytes: Buffer.concat(chunks).length } }));
    });
    await new Promise<void>((resolve) => late.listen(0, "127.0.0.1", resolve));
    const port = (late.address() as AddressInfo).port;
    await new Promise<void>((resolve) => late.close(() => resolve()));
    setTimeout(() => late.listen(port, "127.0.0.1"), 300);
    try {
      const client = new Heaven({ apiKey: "heaven1.test", baseUrl: `http://127.0.0.1:${port}` });
      assert.equal((await client.files.upload("my-site", "/srv/late", streamOf(BINARY, BINARY))).bytes, BINARY.length * 2);
      async function* gen() {
        yield BINARY;
      }
      assert.equal((await client.files.upload("my-site", "/srv/late", gen())).bytes, BINARY.length);
    } finally {
      late.closeAllConnections();
      await new Promise<void>((resolve) => late.close(() => resolve()));
    }
  });

  test("a stream cut short leaves the file unchanged, and is never sent again", async () => {
    files.set("/srv/old", Buffer.from("old"));
    script = ["cut_upload"];
    // Far more than a machine buffers between the client and the server
    // (a loopback connection takes a few MiB, more on a busy machine), so
    // the cut always comes before the stream's end. Made as it is read.
    let left = 1024; // 75 MiB
    const big = new ReadableStream<Uint8Array>({
      pull: (c) => (left-- > 0 ? c.enqueue(BINARY.slice()) : c.close()),
    });
    const e = await rejects(heaven.files.upload("my-site", "/srv/old", big), HeavenError);
    assert.equal(e.kind, "unavailable");
    assert.match(e.message, /cut short after \d+ bytes, so the file is unchanged/);
    assert.deepEqual(files.get("/srv/old"), Buffer.from("old"));
    assert.equal(seen.length, 1);
  });

  test("a source that fails is its own error", async () => {
    const broken = new ReadableStream<Uint8Array>({
      pull: (c) => c.error(new Error("disk read failed")),
    });
    await assert.rejects(heaven.files.upload("my-site", "/srv/x", broken), /disk read failed/);
  });

  test("a download cut short fails its stream after the bytes that arrived, never ends as whole", async () => {
    files.set("/srv/big", Buffer.from(BINARY));
    script = ["cut_download"];
    const reader = (await heaven.files.download("my-site", "/srv/big")).getReader();
    const got: Uint8Array[] = [];
    let cut: unknown;
    try {
      for (let c = await reader.read(); !c.done; c = await reader.read()) got.push(c.value);
    } catch (err) {
      cut = err;
    }
    assert.ok(cut instanceof DownloadCutError, `${cut}`);
    assert.equal(cut.kind, "unavailable");
    assert.equal(cut.bytes, BINARY.length >> 1);
    assert.deepEqual(Buffer.concat(got), Buffer.from(BINARY.subarray(0, cut.bytes)));
    assert.equal(seen.length, 1);
  });

  test("a file download cut short starts over, and never leaves a partial file", async () => {
    files.set("/srv/big", Buffer.from(BINARY));
    const dir = await mkdtemp(join(tmpdir(), "heaven-files-"));
    const dest = join(dir, "big");
    try {
      script = ["cut_download"];
      assert.equal(await heaven.files.downloadFile("my-site", "/srv/big", dest), BINARY.length);
      assert.deepEqual(await readFile(dest), Buffer.from(BINARY));

      await writeFile(dest, "kept");
      await chmod(dest, 0o640);
      script = ["cut_download", "cut_download"];
      await rejects(heaven.files.downloadFile("my-site", "/srv/big", dest), DownloadCutError);
      assert.equal(await readFile(dest, "utf8"), "kept");
      assert.deepEqual(await readdir(dir), ["big"]);

      assert.equal((await rejects(heaven.files.downloadFile("my-site", "/srv/none", dest), HeavenError)).kind, "not_found");
      assert.equal(await readFile(dest, "utf8"), "kept");
      assert.deepEqual(await readdir(dir), ["big"]);

      await heaven.files.downloadFile("my-site", "/srv/big", dest);
      assert.equal((await stat(dest)).mode & 0o777, 0o640); // a replaced file keeps its permissions
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  test("a proxy's answer to a download is sent again", async () => {
    files.set("/srv/f", Buffer.from("data"));
    script = ["proxy_502"];
    assert.equal((await bytesOf(await heaven.files.download("my-site", "/srv/f"))).toString(), "data");
    assert.equal(seen.length, 2);
  });

  test("arguments are checked before anything is sent", async () => {
    await rejects(heaven.files.upload("my-site", "/srv/x", 42 as never), HeavenError);
    await rejects(heaven.files.upload("my-site", "", "x"), HeavenError);
    await rejects(heaven.files.upload("my-site", "/srv/x", "x", { mode: "rw-r--r--" }), HeavenError);
    await rejects(heaven.files.upload("my-site", "/srv/x", "x", { mode: 0o17777 }), HeavenError);
    assert.equal(seen.length, 0);
  });
});
