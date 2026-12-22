// What the SDK sends again, and what it does not.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HeavenError } from "../src/index.ts";
import { clock, refusal, sandbox, serve, type Reply } from "./server.ts";

const passing: Record<string, [Reply, number]> = {
  "a busy sandbox": [refusal(409, "sandbox_busy", { retry_after_seconds: 1 }), 1000],
  "a restart": [refusal(503, "unavailable", { retry_after_seconds: 2 }), 2000],
  "too many starts": [refusal(429, "too_many_starts", { retry_after_seconds: 60, limit: 60 }), 60_000],
  "a proxy without Heaven": [{ status: 502, text: "<html>Bad gateway</html>" }, 0],
  "a lost connection": ["drop", 0],
  "an answer that was cut short": [{ status: 200, text: '{"sandbox":"s"' }, 0],
  "a request that timed out": ["hang", 60_000],
};

for (const [name, [reply, wait]] of Object.entries(passing)) {
  test(`${name} is sent again up to three times with the same key`, async (t) => {
    const tick = clock(t);
    let failures = 3;
    const { heaven, seen } = serve((_, n) => {
      if (reply === "hang") queueMicrotask(() => tick(60_000));
      return n <= failures ? reply : sandbox("running");
    });
    assert.equal((await heaven.sandboxes.create({ name: "web" })).state, "running");
    assert.equal(seen.length, 4);
    assert.equal(new Set(seen.map(r => r.headers.get("idempotency-key"))).size, 1);
    assert.deepEqual(seen.map(r => r.json), Array(4).fill({ name: "web" }));
    [500, 1000, 2000].forEach((step, i) => {
      const waited = seen[i + 1]!.at - seen[i]!.at - wait;
      assert(waited >= step / 2 - 1 && waited <= step * 1.5 + 1, `wait ${i + 1} was ${waited} ms`);
    });

    failures = Infinity;
    seen.length = 0;
    await assert.rejects(heaven.sandboxes.create({ idempotencyKey: "mine" }), (err: unknown) => {
      assert(err instanceof HeavenError);
      assert.equal(err.idempotencyKey, "mine");
      return true;
    });
    assert.equal(seen.length, 4);
  });
}

test("a refusal without a wait, or with a very long one, is thrown at once with its details", async () => {
  for (const [reply, expected] of [
    [refusal(402, "insufficient_credit", { missing_micros: 10_000 }), { code: "insufficient_credit", status: 402, missingMicros: 10_000 }],
    [refusal(403, "permission_missing", { permission: "create" }), { code: "permission_missing", permission: "create" }],
    [refusal(409, "wrong_state", { state: "paused", run: "r" }), { code: "wrong_state", state: "paused", run: "r" }],
    [refusal(503, "unavailable", { retry_after_seconds: 61 }), { code: "unavailable", retryAfterSeconds: 61 }],
    [{ status: 403, text: "<html>Blocked</html>" }, { code: "no_answer", status: 403 }],
  ] as [Reply, object][]) {
    const { heaven, seen } = serve(() => reply);
    await assert.rejects(heaven.sandboxes.create(), expected);
    assert.equal(seen.length, 1);
  }
});

test("maxRetries 0 sends once, and an abort ends the wait between two tries", async () => {
  const once = serve(() => "drop", { maxRetries: 0 });
  await assert.rejects(once.heaven.sandboxes.list(), { code: "no_answer", message: "The connection to Heaven failed. Try again in a moment." });
  assert.equal(once.seen.length, 1);

  const abort = new AbortController();
  const { heaven, seen } = serve(() => (setImmediate(() => abort.abort()), "drop"));
  await assert.rejects(heaven.sandboxes.list({ signal: abort.signal }), { name: "AbortError" });
  assert.equal(seen.length, 1);
});

test("the key goes only to Heaven's own address", async () => {
  const { heaven, seen } = serve(() => ({ json: {} }));
  for (const path of ["//evil.example/x", "/\\evil.example", "https://evil.example/x", "/v2/../x", "/v2/a%2fb", "/v2/x?y=1"]) {
    await assert.rejects(heaven.request({ method: "GET", path }), { code: "invalid_request" }, path);
  }
  assert.equal(seen.length, 0);
  await heaven.request({ method: "POST", path: "/v2/sandboxes", body: {} });
  assert.equal(seen[0]!.headers.get("authorization"), "Bearer project-key");
  assert.ok(seen[0]!.headers.get("idempotency-key"));
});
