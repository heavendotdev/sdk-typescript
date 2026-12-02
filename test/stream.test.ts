// execStream against a loopback lobby that writes its answer a line at a
// time, as the lobby does.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, test } from "node:test";
import { ExecStreamError, Heaven, HeavenError, type HeavenOptions, type OutputChunk } from "../src/index.ts";

interface Sent {
  url: URL;
  headers: IncomingMessage["headers"];
  body: Buffer;
}

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function lobby(serve: (res: ServerResponse, req: IncomingMessage) => unknown, options: HeavenOptions = {}) {
  const sent: Sent[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    sent.push({ url: new URL(req.url!, "http://lobby"), headers: req.headers, body: Buffer.concat(chunks) });
    await serve(res, req);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  close = () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve())));
  return { heaven: new Heaven({ apiKey: "heaven1.test", baseUrl: `http://127.0.0.1:${port}`, ...options }), sent };
}

function begin(res: ServerResponse): void {
  res.writeHead(200, { "Content-Type": "application/x-ndjson", "Heaven-Request-Id": "req-stream" });
  res.flushHeaders();
}

function line(res: ServerResponse, value: unknown): void {
  res.write(JSON.stringify(value) + "\n");
}

function out(res: ServerResponse, stream: "stdout" | "stderr", data: string | Uint8Array): void {
  line(res, { [stream]: Buffer.from(data).toString("base64") });
}

const text = (c: OutputChunk) => Buffer.from(c.data).toString();

describe("execStream", () => {
  test("output arrives before the command ends", async () => {
    let read!: () => void;
    const clientRead = new Promise<void>((resolve) => (read = resolve));
    let ended = false;
    const { heaven, sent } = await lobby(async (res) => {
      begin(res);
      out(res, "stdout", "building\n");
      await clientRead; // the command goes on until the client has its first output
      out(res, "stdout", "done\n");
      line(res, { exit_code: 0 });
      ended = true;
      res.end();
    });
    const run = await heaven.execStream("blog", "make");
    const chunks = run[Symbol.asyncIterator]();
    const first = await chunks.next();
    assert.equal(text(first.value), "building\n");
    assert.equal(ended, false, "the first output came only after the command ended");
    assert.equal(run.exitCode, undefined);
    read();
    const rest: string[] = [];
    for (let n = await chunks.next(); !n.done; n = await chunks.next()) rest.push(text(n.value));
    assert.deepEqual(rest, ["done\n"]);
    assert.equal(run.exitCode, 0);
    assert.equal(run.requestId, "req-stream");
    assert.equal(sent[0]!.url.pathname, "/v1/computer/exec");
    assert.equal(sent[0]!.headers.accept, "application/x-ndjson");
    assert.equal(sent[0]!.headers["idempotency-key"], undefined);
    assert.deepEqual(JSON.parse(sent[0]!.body.toString()), { computer: "blog", command: "make" });
  });

  test("stdout and stderr arrive apart as bytes, and a non-zero exit is the answer", async () => {
    const binary = new Uint8Array([0, 1, 0xff, 0xe2, 10]);
    const { heaven } = await lobby((res) => {
      begin(res);
      out(res, "stdout", binary);
      out(res, "stderr", "warning: x\n");
      // A line split across writes is read whole.
      const half = JSON.stringify({ stdout: Buffer.from("more").toString("base64") }) + "\n";
      res.write(half.slice(0, 5));
      res.write(half.slice(5));
      line(res, { later: true }); // a line this SDK does not know is skipped
      line(res, { exit_code: 3 });
      res.end();
    });
    const stdout: Uint8Array[] = [];
    const stderr: Uint8Array[] = [];
    const run = await heaven.execStream("blog", "make");
    const exit = await run.copyTo({ write: (d) => stdout.push(d) }, { write: (d) => stderr.push(d) });
    assert.equal(exit, 3);
    assert.equal(run.exitCode, 3);
    assert.deepEqual(Buffer.concat(stdout), Buffer.concat([binary, Buffer.from("more")]));
    assert.equal(Buffer.concat(stderr).toString(), "warning: x\n");
  });

  test("a cut stream is unknown, and the command is never sent again", async () => {
    const { heaven, sent } = await lobby((res, req) => {
      begin(res);
      out(res, "stdout", "half");
      setTimeout(() => req.socket.destroy(), 50); // the connection closes mid-answer
    });
    const run = await heaven.execStream("blog", "deploy");
    const got: string[] = [];
    await assert.rejects(
      (async () => {
        for await (const c of run) got.push(text(c));
      })(),
      (err: unknown) => err instanceof ExecStreamError && err.kind === "unknown" && !err.fromHeaven,
    );
    assert.deepEqual(got, ["half"]);
    assert.equal(run.exitCode, undefined);
    assert.equal(sent.length, 1, "a command is never run again");
  });

  test("a stream that ends without its exit status, or with a line that can't be read, is unknown", async () => {
    for (const lines of [[{ stdout: "eA==" }], [{ stdout: "not base64!" }, { exit_code: 0 }], ["garbled"]]) {
      const { heaven } = await lobby((res) => {
        begin(res);
        for (const l of lines) typeof l === "string" ? res.write(l + "\n") : line(res, l);
        res.end();
      });
      const run = await heaven.execStream("blog", "deploy");
      await assert.rejects(run.copyTo({ write() {} }, { write() {} }), (err: unknown) => err instanceof ExecStreamError && !err.fromHeaven);
      await close!();
      close = undefined;
    }
  });

  test("the lobby's error line ends the stream with its message", async () => {
    const message = "The connection closed before the command finished, so whether it ran is unknown. Check the Computer before running it again.";
    const { heaven, sent } = await lobby((res) => {
      begin(res);
      out(res, "stderr", "partial\n");
      line(res, { error: message });
      res.end();
    });
    const run = await heaven.execStream("blog", "deploy");
    const got: OutputChunk[] = [];
    await assert.rejects(
      (async () => {
        for await (const c of run) got.push(c);
      })(),
      (err: unknown) => err instanceof ExecStreamError && err.fromHeaven && err.message === message && err.requestId === "req-stream",
    );
    assert.deepEqual(
      got.map((c) => c.stream),
      ["stderr"],
    );
    assert.equal(sent.length, 1);
  });

  test("a refusal before the stream is the ordinary error, sent once", async () => {
    const paused = { version: 1, error: { kind: "conflict", message: "blog is paused. Run `resume blog` first.", action: { command: "resume", line: "resume blog" } } };
    const busy = { version: 1, error: { kind: "busy", message: "The host is busy, so the command did not run." } };
    for (const [status, body, kind] of [
      [409, JSON.stringify(paused), "conflict"],
      [429, JSON.stringify(busy), "busy"],
      [502, "<html>bad gateway</html>", "unknown"], // a proxy's: the command may have started
    ] as const) {
      const { heaven, sent } = await lobby((res) => {
        res.writeHead(status, { "Content-Type": body.startsWith("{") ? "application/json" : "text/html" });
        res.end(body);
      });
      await assert.rejects(heaven.execStream("blog", "make"), (err: unknown) => err instanceof HeavenError && !(err instanceof ExecStreamError) && err.kind === kind && err.status === status);
      assert.equal(sent.length, 1, `${status} was sent again`);
      await close!();
      close = undefined;
    }
  });

  test("leaving the loop early, cancel() or the signal ends the request", async () => {
    for (const how of ["break", "cancel", "signal"] as const) {
      let gone!: () => void;
      const ended = new Promise<void>((resolve) => (gone = resolve));
      const { heaven } = await lobby((res, req) => {
        begin(res);
        let i = 0;
        const timer = setInterval(() => out(res, "stdout", `line ${i++}\n`), 20);
        req.socket.on("close", () => (clearInterval(timer), gone())); // the client left: the lobby stops the command
      });
      const abort = new AbortController();
      const run = await heaven.execStream("blog", "tail -f log", { signal: abort.signal });
      const reading = (async () => {
        for await (const c of run) {
          assert.equal(text(c), "line 0\n");
          if (how === "break") break;
          if (how === "cancel") run.cancel();
          if (how === "signal") abort.abort(new Error("stopped by the caller"));
        }
      })();
      if (how === "break") await reading;
      else if (how === "cancel") await assert.rejects(reading, (err: unknown) => err instanceof ExecStreamError && /cancelled/.test(err.message));
      else await assert.rejects(reading, /stopped by the caller/);
      await ended;
      assert.equal(run.exitCode, undefined);
      await close!();
      close = undefined;
    }
  });

  test("the stream has its own timeout, apart from other requests'", async () => {
    // The client's short timeout for other requests does not cut it.
    const { heaven } = await lobby(async (res) => {
      begin(res);
      out(res, "stdout", "a");
      await new Promise((r) => setTimeout(r, 400));
      line(res, { exit_code: 0 });
      res.end();
    }, { timeoutMs: 100 });
    assert.equal(await (await heaven.execStream("blog", "sleep 1")).copyTo({ write() {} }, { write() {} }), 0);
    await close!();

    const quiet = await lobby((res) => begin(res));
    const started = Date.now();
    const run = await quiet.heaven.execStream("blog", "sleep 600", { timeoutMs: 300 });
    await assert.rejects(run.copyTo({ write() {} }, { write() {} }), (err: unknown) => err instanceof ExecStreamError && /timeout/.test(err.message));
    assert.ok(Date.now() - started < 5000);
  });

  test("input over 1 MiB goes as the request body, the fields in the query", async () => {
    const { heaven, sent } = await lobby((res) => {
      begin(res);
      line(res, { exit_code: 0 });
      res.end();
    });
    const data = new Uint8Array((1 << 20) + 1);
    const run = await heaven.execStream("blog", "tar xf -", { stdin: data });
    assert.equal(await run.copyTo({ write() {} }, { write() {} }), 0);
    assert.equal(sent[0]!.url.search, "?computer=blog&command=tar+xf+-");
    assert.equal(sent[0]!.headers["content-type"], "application/octet-stream");
    assert.equal(sent[0]!.body.length, data.length);
  });
});
