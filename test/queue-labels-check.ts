// Queue deadlines and fork labels through a real Heaven website, for a
// test that runs it against a stand-in controller and checks what reached
// the controller. Starts whose idempotency key begins with expire- end
// queue_expired, the first reply to one beginning with lose- is lost, and
// the first one beginning with old- meets a controller older than the
// website.
import assert from "node:assert/strict";
import { Heaven, HeavenError, SandboxFailed } from "../src/index.ts";

const env = process.env;
const api = new Heaven({ apiKey: env.HEAVEN_API_KEY!, baseUrl: env.HEAVEN_TEST_ORIGIN! }).sandboxes;
const seed = await api.get(env.HEAVEN_TEST_SEED!);
assert.deepEqual(seed.labels, { team: "web", run: "1" });

assert.equal((await api.create({ name: "made", queueTimeoutSeconds: 600, idempotencyKey: "made" })).state, "running");
const queued = await api.create({ name: "queued", queueTimeoutSeconds: 90, wait: false, idempotencyKey: "queued" });
assert.equal(queued.state, "queued");
assert(queued.status.queue_expires_at, "a queued start does not say until when");
assert.equal((await api.create({ name: "plain", idempotencyKey: "plain" })).state, "running");

const copied = await seed.fork({ name: "copied", labels: { team: "web", run: "2" }, queueTimeoutSeconds: 30, idempotencyKey: "copied" });
assert.deepEqual(copied.labels, { team: "web", run: "2" });
assert.deepEqual((await seed.fork({ name: "none", labels: {}, idempotencyKey: "none" })).labels, {});
assert.deepEqual((await seed.fork({ name: "bare", idempotencyKey: "bare" })).labels, {});
assert.deepEqual((await seed.fork({ name: "inherit", labels: seed.labels, idempotencyKey: "inherit" })).labels, seed.labels);

// Heaven copies the original's labels as it accepts the fork, and labels
// change them. The first answer to lose-copy is lost, and the original's
// labels are edited before the repeat, which gets the same copy with the
// labels it got first: its team is still web.
assert.deepEqual((await seed.fork({ name: "copy-all", copyLabels: true, idempotencyKey: "copy-all" })).labels, { team: "web", run: "1" });
const changed = await seed.fork({ name: "copy-changed", copyLabels: true, labels: { run: "", stage: "review" }, idempotencyKey: "lose-copy" });
assert.deepEqual(changed.labels, { team: "web", stage: "review" });
assert.deepEqual((await api.get(seed.id)).labels, { team: "api", run: "9" });

assert.equal((await seed.start({ queueTimeoutSeconds: 45, idempotencyKey: "start" })).state, "running");
const paused = await api.get(env.HEAVEN_TEST_PAUSED!);
assert.equal((await paused.resume({ queueTimeoutSeconds: 86400, idempotencyKey: "resume" })).state, "running");

// The website answers 503 for the lost reply, and the SDK asks again with
// the same key.
assert.equal((await api.create({ name: "lost", queueTimeoutSeconds: 120, idempotencyKey: "lose-lost" })).state, "running");

// The website is ahead of its controller, which refuses the deadline. The
// website answers 503 and asks for 30 seconds, and the SDK sends the same
// request again, which the upgraded controller takes. The wait is noted
// instead of slept.
const waits: number[] = [];
const schedule = globalThis.setTimeout;
globalThis.setTimeout = ((callback: () => void, ms?: number) =>
  schedule(callback, ms !== undefined && ms >= 25_000 && ms <= 40_000 ? (waits.push(ms), 0) : ms)) as unknown as typeof setTimeout;
try {
  assert.equal((await api.create({ name: "upgraded", queueTimeoutSeconds: 60, idempotencyKey: "old-upgrade" })).state, "running");
} finally {
  globalThis.setTimeout = schedule;
}
assert(waits.length === 1 && waits[0]! >= 30_000, `the SDK did not wait as Heaven asked: ${waits}`);
assert.deepEqual((await api.list()).filter(b => b.name === "upgraded").map(b => b.name), ["upgraded"]);

// A create that waited too long fails and is not deleted. A start goes back
// to its save.
const spare = await api.get(env.HEAVEN_TEST_SPARE!);
for (const [call, state] of [
  [() => api.create({ name: "late", queueTimeoutSeconds: 1, idempotencyKey: "expire-late" }), "failed"],
  [() => spare.start({ queueTimeoutSeconds: 5, idempotencyKey: "expire-start" }), "stopped"],
] as const) {
  await assert.rejects(call(), (error: unknown) => {
    assert(error instanceof SandboxFailed, String(error));
    assert.equal(error.state, state);
    assert.equal((error.handle as { reason?: { code: string } }).reason?.code, "queue_expired");
    return true;
  });
}

// Out of range: refused before anything is sent, or by the website.
for (const bad of [0, 86401]) {
  await assert.rejects(api.create({ name: "bad", queueTimeoutSeconds: bad, idempotencyKey: `bad-${bad}` }), (error: unknown) => {
    assert(error instanceof HeavenError || error instanceof RangeError || error instanceof TypeError, String(error));
    assert(String(error).includes("queue_timeout_seconds") || (error as HeavenError).field === "queue_timeout_seconds", String(error));
    return true;
  });
}
console.log("Queue and labels check passed.");
