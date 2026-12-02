import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { Heaven, HeavenError, type Operation } from "../src/index.ts";
import { fixture, refusal, routes, serve, type Reply, type Seen } from "./server.ts";

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function lobby(answer: (req: Seen, n: number) => Reply | Promise<Reply>, options = {}) {
  const s = await serve(answer, options);
  close = s.close;
  return s;
}

describe("reads", () => {
  test("list sends the key and its filters, a list as a repeated field, and answers the lobby's list", async () => {
    const { heaven, seen } = await lobby(() => ({ json: fixture("computers/view") }));
    const list = await heaven.computers.list({ pool: "web", states: ["running", "failed"], limit: 100 });
    assert.deepEqual(
      list.computers?.map((c) => [c.name, c.state]),
      [["my-api", "running"], ["my-site", "running"]],
    );
    assert.equal(list.total, 2);
    const req = seen[0]!;
    assert.equal(req.method, "GET");
    assert.equal(req.url.pathname, "/v1/computer/");
    assert.deepEqual(req.url.searchParams.getAll("states"), ["running", "failed"]);
    assert.equal(req.url.searchParams.get("pool"), "web");
    assert.equal(req.url.searchParams.get("limit"), "100");
    assert.equal(req.headers.authorization, "Bearer heaven1.test");
    assert.equal(req.headers["idempotency-key"], undefined);
  });

  test("each follows next until the last page", async () => {
    const page = fixture("computers/view").data;
    const { heaven, seen } = await lobby((req) =>
      req.url.searchParams.get("after") ? { json: { version: 1, data: { computers: [page.computers[1]], total: 2 } } } : { json: { version: 1, data: { computers: [page.computers[0]], total: 2, next: "my-api" } } },
    );
    const names: string[] = [];
    for await (const c of heaven.computers.each({ pool: "web" })) names.push(c.name);
    assert.deepEqual(names, ["my-api", "my-site"]);
    assert.deepEqual(
      seen.map((s) => s.url.searchParams.get("after")),
      [null, "my-api"],
    );
  });

  test("a read whose connection failed before any answer is sent again", async () => {
    const { heaven, seen } = await lobby((_, n) => (n === 1 ? "drop" : { json: fixture("computers/view") }));
    const list = await heaven.computers.list();
    assert.equal(list.total, 2);
    assert.equal(seen.length, 2);
  });
});

describe("changes", () => {
  test("create sends its fields as JSON under a request ID, and answers the operation with that ID", async () => {
    const { heaven, seen } = await lobby((req) => ({ json: { version: 1, data: { ...fixture("computers/create").data, request_id: req.headers["idempotency-key"] } } }));
    const created = await heaven.computers.create({ name: "my-site", pool: "web", tags: ["blog"] });
    const req = seen[0]!;
    assert.equal(req.url.pathname, "/v1/computer/create");
    assert.deepEqual(req.json, { name: "my-site", pool: "web", tags: ["blog"] });
    assert.ok(req.headers["idempotency-key"]);
    assert.ok("operation" in created);
    assert.equal(created.request_id, req.headers["idempotency-key"]);
    assert.equal(created.operation.state, "accepted");
    assert.equal(created.ssh_dest, "my-site@heaven.dev");
  });

  test("create sends count and cpu as the strings the API takes", async () => {
    const { heaven, seen } = await lobby(() => ({ json: { version: 1, data: { request_id: "r", computers: [] } } }));
    await heaven.computers.create({ count: 3, cpu: 2, pool: "web" });
    assert.deepEqual(seen[0]!.json, { count: "3", cpu: "2", pool: "web" });
  });

  test("a change whose connection failed before any answer is sent again with the same request ID", async () => {
    const { heaven, seen } = await lobby((_, n) => (n === 1 ? "drop" : { json: fixture("computers/restart") }));
    const restarted = await heaven.computers.restart("my-site", { requestId: "restart-1" });
    assert.equal(restarted.operation.kind, "restart");
    assert.deepEqual(
      seen.map((s) => [s.json, s.headers["idempotency-key"]]),
      [
        [{ computer: "my-site", action: "restart" }, "restart-1"],
        [{ computer: "my-site", action: "restart" }, "restart-1"],
      ],
    );
  });

  test("a change that timed out is not sent again; its error names the request ID that gets its answer", async () => {
    const { heaven, seen } = await lobby((_, n) => (n === 1 ? "hang" : { json: fixture("computers/stop") }), { timeoutMs: 200 });
    const err = await heaven.computers.stop("my-site").catch((e) => e);
    assert.ok(err instanceof HeavenError);
    assert.equal(err.kind, "unknown");
    assert.equal(seen.length, 1);
    const id = seen[0]!.headers["idempotency-key"];
    assert.equal(err.requestId, id);
    assert.match(err.message, new RegExp(`request ID ${id}`));
    // The caller's retry reuses it, so Heaven answers the first stop.
    const stopped = await heaven.computers.stop("my-site", { requestId: err.requestId });
    assert.ok(stopped.pool_note);
    assert.equal(seen[1]!.headers["idempotency-key"], id);
  });

  test("delete names its Computers and answers each one's result", async () => {
    const { heaven, seen } = await lobby(() => ({ json: fixture("computers/delete") }));
    const removed = await heaven.computers.delete(["my-site", "my-api"]);
    assert.deepEqual(seen[0]!.json, { computers: ["my-site", "my-api"] });
    assert.deepEqual(
      removed.results?.map((r) => [r.computer.name, r.operation?.kind]),
      [["my-site", "delete"], ["my-api", "delete"]],
    );
  });
});

describe("refusals", () => {
  test("a refusal keeps its kind, message, request ID, page and suggested command", async () => {
    const { heaven } = await lobby(() =>
      refusal(402, {
        kind: "payment_required",
        message: "Pool web is stopped until its plan is paid.",
        request_id: "start-7",
        url: "https://heaven.dev/billing",
        action: { command: "pool start", line: "pool start web" },
      }),
    );
    const err = await heaven.computers.start("my-site", { requestId: "start-7" }).catch((e) => e);
    assert.ok(err instanceof HeavenError);
    assert.equal(err.kind, "payment_required");
    assert.equal(err.status, 402);
    assert.equal(err.message, "Pool web is stopped until its plan is paid.");
    assert.equal(err.requestId, "start-7");
    assert.equal(err.url, "https://heaven.dev/billing");
    assert.deepEqual(err.action, { command: "pool start", line: "pool start web" });
  });

  test("a refusal is not sent again, and rate_limited says when to retry", async () => {
    const { heaven, seen } = await lobby(() => refusal(429, { kind: "rate_limited", message: "Too many requests." }, { "Retry-After": "3" }));
    const err = await heaven.computers.list().catch((e) => e);
    assert.equal(err.kind, "rate_limited");
    assert.equal(err.retryAfter, 3);
    assert.equal(seen.length, 1);
  });

  test("an unknown outcome keeps the operation it may have started", async () => {
    const { heaven } = await lobby(() => refusal(503, { kind: "unknown", message: "The outcome is unknown.", request_id: "c-1", operation_id: "op-1" }));
    const err = await heaven.computers.create({ name: "x" }, { requestId: "c-1" }).catch((e) => e);
    assert.equal(err.kind, "unknown");
    assert.equal(err.operationId, "op-1");
    assert.equal(err.requestId, "c-1");
  });

  test("an answer that is not the lobby's is unknown for a change and unavailable for a read", async () => {
    const { heaven } = await lobby(() => ({ status: 502, text: "<html>Bad gateway</html>" }));
    const change = await heaven.computers.restart("my-site", { requestId: "r-9" }).catch((e) => e);
    assert.equal(change.kind, "unknown");
    assert.equal(change.requestId, "r-9");
    const read = await heaven.computers.view("my-site").catch((e) => e);
    assert.equal(read.kind, "unavailable");
  });
});

describe("operations", () => {
  test("wait asks Heaven to hold each read until the operation finishes, and answers it", async () => {
    const done = fixture("operations/read").data.operation as Operation;
    const { heaven, seen } = await lobby((_, n) => ({ json: { version: 1, data: { operation: { ...done, state: n < 2 ? "accepted" : "complete" } } } }));
    const op = await heaven.operations.wait(done.id, { timeoutMs: 120_000 });
    assert.equal(op.state, "complete");
    assert.equal(seen.length, 2);
    assert.equal(seen[0]!.url.searchParams.get("wait"), "true");
    assert.match(seen[0]!.url.searchParams.get("timeout")!, /^(119|120)s$/);
  });

  test("an expired server wait reads the current operation without waiting again", async () => {
    const op = { ...fixture("operations/read").data.operation, state: "accepted" };
    const { heaven, seen } = await lobby((req) => req.url.searchParams.has("wait")
      ? refusal(503, { kind: "unknown", message: "Still in progress.", operation_id: op.id })
      : { json: { version: 1, data: { operation: op } } });
    assert.equal((await heaven.operations.wait(op.id, { timeoutMs: 2000 })).state, "accepted");
    assert.equal(seen.length, 2);
    assert.equal(seen[1]!.url.searchParams.toString(), "operation=" + op.id);
  });

  test("wait answers the operation still accepted once its time is up", async () => {
    const op = { ...fixture("operations/read").data.operation, state: "accepted" };
    const { heaven } = await lobby(() => ({ json: { version: 1, data: { operation: op } } }));
    const read = await heaven.operations.wait(op.id, { timeoutMs: 500 });
    assert.equal(read.state, "accepted");
  });
});

describe("exec", () => {
  test("runs a command and answers its output and exit status", async () => {
    const { heaven, seen } = await lobby(() => ({ json: fixture("exec/run") }));
    const result = await heaven.exec("my-site", "uname -a", { stdin: "hello" });
    assert.equal(result.exitCode, 0);
    assert.match(result.text(), /^Linux my-site/);
    assert.deepEqual(seen[0]!.json, { computer: "my-site", command: "uname -a", stdin: Buffer.from("hello").toString("base64") });
    assert.equal(seen[0]!.headers["idempotency-key"], undefined);
  });

  test("a non-zero exit is an answer, not an error", async () => {
    const { heaven } = await lobby(() => ({ json: { version: 1, data: { output: Buffer.from("no\n").toString("base64"), exit_code: 2 } }, headers: { "Heaven-Exit-Status": "2" } }));
    const result = await heaven.exec("my-site", "false");
    assert.equal(result.exitCode, 2);
    assert.equal(result.text(), "no\n");
  });

  test("input over 1 MiB is streamed as the body, the fields in the query", async () => {
    const { heaven, seen } = await lobby(() => ({ json: fixture("exec/run") }));
    const input = new Uint8Array((1 << 20) + 1).fill(7);
    await heaven.exec("my-site", "wc -c", { stdin: input });
    const req = seen[0]!;
    assert.equal(req.headers["content-type"], "application/octet-stream");
    assert.equal(req.url.searchParams.get("computer"), "my-site");
    assert.equal(req.url.searchParams.get("command"), "wc -c");
    assert.equal(req.body.length, input.length);
  });

  test("a command whose answer was lost is never run again, and its outcome is unknown", async () => {
    const { heaven, seen } = await lobby(() => "drop");
    const err = await heaven.exec("my-site", "make deploy").catch((e) => e);
    assert.ok(err instanceof HeavenError);
    assert.equal(err.kind, "unknown");
    assert.equal(err.requestId, undefined);
    assert.equal(seen.length, 1);
  });
});

describe("command", () => {
  // Each command's retry class and whether it has the --request-id flag,
  // as the catalog (internal/commandcatalog) defines them. `pool delete`
  // and `transfer` are the customer commands whose two differ today: the
  // lobby takes a request ID for them (TakesRequestID, the flag), though
  // their class is `reconcile`.
  const classes: Record<string, [retry: string, requestIdFlag: boolean]> = {
    restart: ["request-id", true],
    "pool view": ["read", false],
    "share add": ["reconcile", false],
    "pool delete": ["reconcile", true],
    transfer: ["reconcile", true],
  };
  // The catalog's answer to `command view NAME`, with the route the catalog derives.
  function catalog(req: Seen, path?: string): Reply | undefined {
    if (req.url.pathname !== "/v1/command/") return undefined;
    const name = req.url.searchParams.get("command")!;
    const r = routes.get(name)!;
    const [retry, flag] = classes[name]!;
    const route = { method: r.method, path: path ?? r.path, ...(r.action ? { action: r.action } : {}), ...(r.view ? { view: r.view } : {}) };
    const flags = [{ name: "organization" }, ...(flag ? [{ name: "request-id" }] : [])];
    return { json: { version: 1, data: { commands: [{ name, fields: [], restricted: false, grantable: true, retry, flags, route }] } } };
  }

  test("routes a change by the catalog, with its action and a request ID, reading the catalog once", async () => {
    const { heaven, seen } = await lobby((req) => catalog(req) ?? { json: fixture("computers/restart") });
    const first = await heaven.command("restart", { computer: "my-site" });
    await heaven.command("restart", { computer: "my-api" });
    const sent = seen.filter((s) => s.url.pathname !== "/v1/command/");
    assert.equal(seen.length - sent.length, 1);
    assert.equal(sent[0]!.url.pathname, "/v1/computer/modify");
    assert.deepEqual(sent[0]!.json, { computer: "my-site", action: "restart" });
    assert.ok(sent[0]!.headers["idempotency-key"]);
    assert.equal(first.status, 200);
  });

  test("routes a read's view into its query", async () => {
    const { heaven, seen } = await lobby((req) => catalog(req) ?? { json: fixture("pools/view") });
    await heaven.command("pool view", { pool: "web" });
    const req = seen.at(-1)!;
    assert.equal(req.method, "GET");
    assert.equal(req.url.pathname, routes.get("pool view")!.path);
    assert.equal(req.url.searchParams.get("pool"), "web");
  });

  test("a command harmless to repeat goes without a request ID", async () => {
    const { heaven, seen } = await lobby((req) => catalog(req) ?? { json: { version: 1, data: {} } });
    await heaven.command("share add", { computer: "my-site", email: "a@example.com" });
    assert.equal(seen.at(-1)!.headers["idempotency-key"], undefined);
  });

  test("a command that takes a request ID gets one though its retry class is reconcile, and a lost answer is asked for again with it", async () => {
    for (const name of ["pool delete", "transfer"]) {
      const { heaven, seen } = await lobby((req, n) => catalog(req) ?? (n === 2 ? "drop" : { json: { version: 1, data: {} } }));
      await heaven.command(name, {});
      const sent = seen.filter((s) => s.url.pathname !== "/v1/command/");
      assert.equal(sent.length, 2, name);
      assert.ok(sent[0]!.headers["idempotency-key"], name);
      assert.equal(sent[1]!.headers["idempotency-key"], sent[0]!.headers["idempotency-key"], name);
      await close!();
      close = undefined;
    }
  });

  test("a request ID for a command that takes none is refused before anything is sent", async () => {
    const { heaven, seen } = await lobby((req) => catalog(req) ?? { json: { version: 1, data: {} } });
    const err = await heaven.command("share add", { computer: "my-site", email: "a@example.com" }, { requestId: "x" }).catch((e) => e);
    assert.ok(err instanceof HeavenError);
    assert.equal(err.kind, "invalid");
    assert.deepEqual(
      seen.map((s) => s.url.pathname),
      ["/v1/command/"],
    );
  });

  test("a catalog route off the configured origin is refused before the key is sent", async () => {
    const elsewhere = await serve(() => ({ json: { version: 1, data: {} } }));
    try {
      const { heaven, seen } = await lobby((req) => catalog(req, `${elsewhere.heaven.baseUrl}/v1/computer/modify`) ?? { json: fixture("computers/restart") });
      const err = await heaven.command("restart", { computer: "my-site" }).catch((e) => e);
      assert.equal(err.kind, "invalid");
      assert.equal(elsewhere.seen.length, 0);
      assert.equal(seen.length, 1);
    } finally {
      await elsewhere.close();
    }
  });
});

describe("where the key goes", () => {
  test("a path that would leave the configured origin is refused, and no host sees the key", async () => {
    const elsewhere = await serve(() => ({ json: { version: 1, data: {} } }));
    try {
      const { heaven, seen } = await lobby(() => ({ json: { version: 1, data: {} } }));
      const other = new URL(elsewhere.heaven.baseUrl).host;
      for (const path of [`http://${other}/v1/computer/`, `//${other}/v1/computer/`, `/\\${other}/v1/computer/`, `\\\\${other}/v1/computer/`, "v1/computer/", "javascript:alert(1)"]) {
        for (const method of ["GET", "POST"] as const) {
          const err = await heaven.request({ method, path, body: method === "POST" ? {} : undefined, requestId: "r" }).catch((e) => e);
          assert.ok(err instanceof HeavenError, path);
          assert.equal(err.kind, "invalid", path);
        }
      }
      assert.equal(elsewhere.seen.length, 0);
      assert.equal(seen.length, 0);
    } finally {
      await elsewhere.close();
    }
  });

  test("a redirect is not followed with the key", async () => {
    const elsewhere = await serve(() => ({ json: { version: 1, data: {} } }));
    try {
      const { heaven } = await lobby(() => ({ status: 307, text: "", headers: { Location: `${elsewhere.heaven.baseUrl}/v1/computer/` } }));
      const err = await heaven.computers.list({}).catch((e) => e);
      assert.ok(err instanceof HeavenError);
      assert.equal(elsewhere.seen.length, 0);
    } finally {
      await elsewhere.close();
    }
  });

  test("the base URL is HTTPS, or HTTP only on loopback", () => {
    for (const ok of ["https://heaven.dev", "https://heaven-staging.dev/", "http://127.0.0.1:8080", "http://localhost:3000", "http://[::1]:9"]) {
      assert.doesNotThrow(() => new Heaven({ apiKey: "heaven1.test", baseUrl: ok }), ok);
    }
    for (const bad of ["http://heaven.dev", "http://10.0.0.5", "http://127.0.0.1.example.com", "ftp://heaven.dev", "https://user:pw@heaven.dev", "heaven.dev"]) {
      assert.throws(() => new Heaven({ apiKey: "heaven1.test", baseUrl: bad }), (e) => e instanceof HeavenError && e.kind === "invalid", bad);
    }
  });
});

test("the typed methods' routes are the catalog's", async () => {
  const { heaven, seen } = await lobby((req) => (req.url.pathname === "/v1/operation/" ? { json: fixture("operations/read") } : req.url.pathname === "/v1/computer/exec" ? { json: fixture("exec/run") } : { json: { version: 1, data: { request_id: "r", results: [], computers: [], total: 0, operation: {} } } }));
  const calls: [string, () => Promise<unknown>][] = [
    ["view", () => heaven.computers.list()],
    ["create", () => heaven.computers.create({ name: "a" })],
    ["delete", () => heaven.computers.delete("a")],
    ["start", () => heaven.computers.start("a")],
    ["stop", () => heaven.computers.stop("a")],
    ["restart", () => heaven.computers.restart("a")],
    ["operation view", () => heaven.operations.view("op")],
    ["exec", () => heaven.exec("a", "true")],
  ];
  for (const [command, call] of calls) {
    await call();
    const req = seen.at(-1)!;
    const route = routes.get(command)!;
    assert.deepEqual([req.method, req.url.pathname, req.json?.action ?? null], [route.method, route.path, route.action], command);
  }
});
