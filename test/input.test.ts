// The input of a running command: every byte arrives once and in order,
// whatever is lost on the way, or the writer is told.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HeavenError, SandboxTimeout } from "../src/index.ts";
import { clock, job, refusal, sandbox, serve, type Reply, type Seen } from "./server.ts";

const INPUT = "/v2/sandboxes/s/jobs/j/input";

/**
 * A command that takes its input as the guest does, and what happens to each
 * request on the way. Data after a gap is not taken, and once the command has
 * ended the answer only repeats the offset of the request.
 */
function reader(options: { has?: string; room?: () => number; busy?: () => boolean; way?: (n: number, req: Seen) => Reply | "lose" | undefined } = {}) {
  const { room = () => Infinity, busy = () => false, way = () => undefined } = options;
  let taken = Buffer.from(options.has ?? "");
  let closed = false, ended = false;
  let requests = 0;
  const server = serve(async (r) => {
    if (r.url.pathname === "/v2/sandboxes/s") return sandbox("running");
    if (r.url.pathname.endsWith("/logs")) return job("running", { stdout: "?", next: "1" });
    if (r.url.pathname !== INPUT) return job(ended ? "finished" : "running");
    const { offset, data, end } = r.json as { offset: number; data: string; end: boolean };
    const action = way(++requests, r);
    if (action !== undefined && action !== "lose") return action;
    const part = Buffer.from(data, "base64");
    assert(part.length <= 512 * 1024, "a request carried too much");
    if (!closed && !ended && offset <= taken.length && !busy()) {
      const fresh = part.subarray(taken.length - offset);
      const went = fresh.subarray(0, room());
      taken = Buffer.concat([taken, went]);
      closed = end && went.length === fresh.length;
    }
    return action === "lose" ? "drop" : { json: { sandbox: "s", job: "j", offset: ended ? offset : taken.length, closed: closed || ended } };
  });
  const inputs = () => server.seen.filter(r => r.url.pathname === INPUT);
  return {
    ...server, inputs, text: () => taken.toString(), taken: () => taken, closed: () => closed,
    end: () => { ended = true; }, stopReading: () => { closed = true; },
    sent: () => inputs().map(r => [r.json.offset, Buffer.from(r.json.data, "base64").toString(), ...(r.json.end ? ["end"] : [])]),
    start: async (more = {}) => (await server.heaven.sandboxes.get("s")).exec("cat", { stdinOpen: true, wait: false, ...more }),
  };
}

test("live input is asked for with the command, and arrives in order until it is closed", async () => {
  const r = reader();
  const cat = await r.start({ stdinTimeoutSeconds: 60 });
  assert.deepEqual(r.seen[1]!.json, { command: "cat", stdin_open: true, stdin_timeout_seconds: 60 });
  // Nobody waits for the write before.
  const answers = await Promise.all([cat.writeStdin("hé"), cat.writeStdin(Uint8Array.of(33)), cat.stdinStatus(), cat.closeStdin()]);
  assert.deepEqual(answers, [{ offset: 3, closed: false }, { offset: 4, closed: false }, { offset: 4, closed: false }, { offset: 4, closed: true }]);
  assert.deepEqual(r.sent(), [[0, "hé"], [3, "!"], [0, ""], [4, "", "end"]]);
  assert.deepEqual(r.inputs()[0]!.json, { offset: 0, data: "aMOp", end: false });
  // Closing twice is fine. Writing after it is a mistake.
  assert.deepEqual(await cat.closeStdin(), { offset: 4, closed: true });
  await assert.rejects(cat.writeStdin("x"), { code: "stdin_closed", job: "j" });
  assert.equal(r.inputs().length, 4);
});

test("a large write goes in parts, at the speed of the command", async (t) => {
  clock(t);
  const data = Buffer.alloc(1_300_000, "0123456789");
  let asked = 0;
  const r = reader({ room: () => ++asked % 2 ? 200_000 : 0 });
  const cat = await r.start();
  const buffer = new Uint8Array(data);
  const write = cat.writeStdin(buffer);
  buffer.fill(0); // The caller can use its buffer again at once.
  assert.deepEqual(await write, { offset: data.length, closed: false });
  assert(r.taken().equals(data));
  const inputs = r.inputs();
  inputs.slice(1).forEach((s, i) => {
    const took = s.json.offset - inputs[i]!.json.offset;
    assert.equal(s.at - inputs[i]!.at, took ? 0 : 250, "it did not wait for the command to read");
  });
});

test("a lost answer is asked for again with the same request, and nothing arrives twice", async (t) => {
  clock(t);
  const r = reader({ way: n => n <= 6 ? "lose" : undefined });
  const cat = await r.start();
  assert.deepEqual(await cat.writeStdin("once"), { offset: 4, closed: false });
  await cat.closeStdin();
  assert.equal(r.text(), "once");
  const repeats = r.inputs().slice(0, 7);
  assert.equal(new Set(repeats.map(s => s.body.toString() + s.headers.get("idempotency-key"))).size, 1);
  assert.equal(r.seen.filter(s => s.url.pathname.endsWith("/exec")).length, 1);
});

test("after a write that failed, nothing goes on until the caller settles it", async (t) => {
  clock(t);
  for (const settle of ["the same data", "what is left"]) {
    let down = false;
    const r = reader({ room: () => 3, way: () => down ? "lose" : undefined });
    const cat = await r.start();
    await cat.writeStdin("one ");
    down = true;
    const [failed, next, close] = await Promise.allSettled([cat.writeStdin("two "), cat.writeStdin("three"), cat.closeStdin()]);
    assert(failed.status === "rejected" && next.status === "rejected" && close.status === "rejected");
    const err = failed.reason;
    assert(err instanceof HeavenError);
    assert.deepEqual([err.code, err.job, err.offset], ["no_answer", "j", 4]);
    assert(err.idempotencyKey && err.attempts! > 4);
    assert.match(err.message, /Write the same data again with offset 4\./);
    for (const { reason } of [next, close]) assert.deepEqual([reason.code, reason.offset], ["stdin_conflict", 4]);
    down = false;
    // Reading how far it is does not settle anything.
    for (const read of [() => cat.stdinStatus(), () => cat.writeStdin("")]) {
      assert.deepEqual(await read(), { offset: 8, closed: false });
      await assert.rejects(cat.writeStdin("three"), { code: "stdin_conflict", offset: 4 });
      await assert.rejects(cat.closeStdin(), { code: "stdin_conflict", offset: 4 });
    }
    if (settle === "the same data") await cat.writeStdin("two ", { offset: err.offset });
    else await assert.rejects(cat.closeStdin({ offset: 6 }), { code: "stdin_offset", offset: 8 });
    await cat.writeStdin("three", settle === "the same data" ? {} : { offset: 8 });
    await cat.closeStdin();
    assert.equal(r.text(), "one two three", settle);
  }
});

test("an abort in the queue sends nothing, and one under way has to be settled", async () => {
  let hang = true;
  const abort = new AbortController(), queued = new AbortController();
  const r = reader({ way: () => hang ? (setImmediate(() => abort.abort()), "hang") : undefined });
  const cat = await r.start();
  const first = cat.writeStdin("a", { signal: abort.signal });
  const second = cat.writeStdin("b", { signal: queued.signal });
  queued.abort();
  const ended = await Promise.allSettled([first, second]);
  assert.deepEqual(ended.map(e => e.status === "rejected" && e.reason.name), ["AbortError", "AbortError"]);
  assert.equal(r.inputs().length, 1);
  hang = false;
  await assert.rejects(cat.writeStdin("c"), { code: "stdin_conflict", offset: 0 });
  assert.deepEqual(await cat.stdinStatus(), { offset: 0, closed: false });
  await cat.writeStdin("c", { offset: 0 });
  await cat.closeStdin();
  assert.equal(r.text(), "c");
});

test("a command that can have input already gets more only at an offset that the caller gives", async () => {
  const handles = {
    "the same exec again": (r: ReturnType<typeof reader>) => r.start({ idempotencyKey: "j" }),
    "a reference": (r: ReturnType<typeof reader>) => r.heaven.sandboxes.job({ sandbox: "s", job: "j" }),
    "its job ID": async (r: ReturnType<typeof reader>) => (await r.heaven.sandboxes.get("s")).result("j"),
  };
  for (const [name, open] of Object.entries(handles)) {
    const r = reader({ has: "one two " });
    const handle = await open(r);
    // Nothing is taken for granted and nothing is appended.
    await assert.rejects(handle.writeStdin("one "), { code: "stdin_offset", offset: 8, message: /already has 8 bytes/ }, name);
    await assert.rejects(handle.closeStdin(), { code: "stdin_offset", offset: 8 }, name);
    await assert.rejects(handle.writeStdin("x", { offset: 9 }), { code: "stdin_offset", offset: 8, message: /leave a gap/ }, name);
    assert.equal(r.text(), "one two ");
    // The same input again from its start, in other pieces.
    await handle.writeStdin("one t", { offset: 0 });
    await assert.rejects(handle.closeStdin(), { code: "stdin_offset", offset: 8, message: /has 8 bytes of input, not 5/ });
    await handle.writeStdin("wo th");
    await handle.writeStdin("ree");
    await handle.closeStdin();
    assert.equal(r.text(), "one two three", name);

    // Or on from what it has.
    const on = reader({ has: "one " });
    const again = await open(on);
    const { offset } = await again.stdinStatus();
    await again.writeStdin("two", { offset });
    await again.closeStdin({ offset: 7 });
    assert.deepEqual([on.text(), on.closed()], ["one two", true]);

    // One that has none begins at 0.
    const fresh = reader();
    await (await open(fresh)).writeStdin("a");
    assert.deepEqual(fresh.sent(), [[0, ""], [0, "a"]]);
  }
});

test("handles of one command take turns, and none hides what another wrote", async () => {
  const r = reader();
  const cat = await r.start();
  // The chunks of a stream write on where their job is.
  for await (const chunk of cat.stream()) {
    await chunk.writeStdin("one ");
    break;
  }
  await cat.writeStdin("1 ");
  assert.equal(r.text(), "one 1 ");
  const other = await (await r.heaven.sandboxes.get("s")).result("j");
  await other.writeStdin("two ", { offset: 6 });
  await assert.rejects(cat.writeStdin("2"), { code: "stdin_conflict", offset: 10 });
  await assert.rejects(cat.closeStdin(), { code: "stdin_conflict", offset: 10 });
  await other.writeStdin("three");
  assert.equal(r.text(), "one 1 two three");
});

test("input that is not known to have arrived is an error when the command takes no more", async () => {
  // It ended while an answer was lost. The next answer repeats the request's offset.
  const lost = reader({ way: n => (n === 1 ? "lose" : undefined) });
  const cat = await lost.start();
  const write = cat.writeStdin("all of it");
  lost.end();
  await assert.rejects(write, { code: "stdin_closed", job: "j", message: /from offset 0 is not known to have arrived/ });
  await assert.rejects(cat.closeStdin(), { code: "stdin_closed" });

  // It has part of a write and then stops reading.
  let r: ReturnType<typeof reader>;
  r = reader({ room: () => 2, way: n => void (n === 3 && r.stopReading()) });
  const head = await r.start();
  await assert.rejects(head.writeStdin("abcdef"), { code: "stdin_closed", message: /from offset 4 is not known/ });
  assert.deepEqual(await head.stdinStatus(), { offset: 4, closed: true });

  // What was known to have arrived did, and closing is then fine.
  const done = reader();
  const all = await done.start();
  await all.writeStdin("ab");
  done.end();
  assert.deepEqual(await all.closeStdin(), { offset: 2, closed: true });
  await all.writeStdin("ab", { offset: 0 });
  await assert.rejects(all.writeStdin("abc", { offset: 0 }), { code: "stdin_closed", message: /from offset 2 is/ });

  // An ended command does not say how much it had, whatever its offset is.
  const late = reader({ has: "one two" });
  late.end();
  const job = await late.heaven.sandboxes.job({ sandbox: "s", job: "j" });
  assert.deepEqual(await job.stdinStatus(), { offset: 0, closed: true });
  await assert.rejects(job.closeStdin({ offset: 7 }), { code: "stdin_closed" });
  await assert.rejects(job.writeStdin("one two", { offset: 0 }), { code: "stdin_closed" });
});

test("closeStdin asks again until the input is closed, and gives up in time", async (t) => {
  clock(t);
  let held = 0;
  const r = reader({ busy: () => held-- > 0 });
  const cat = await r.start();
  await cat.writeStdin("ab");
  held = 3;
  assert.deepEqual(await cat.closeStdin(), { offset: 2, closed: true });
  const ends = r.inputs().filter(s => s.json.end);
  assert.deepEqual(ends.map(s => s.json.offset), [2, 2, 2, 2]);
  assert.deepEqual(ends.slice(1).map((s, i) => s.at - ends[i]!.at), [250, 500, 1000]);

  const stuck = reader({ busy: () => true });
  const never = await stuck.start();
  await assert.rejects(never.closeStdin({ timeoutMs: 3000 }), (err: unknown) => {
    assert(err instanceof SandboxTimeout);
    assert.equal(err.handle, never);
    assert.match(err.message, /can still be open\. Call closeStdin again\./);
    return true;
  });
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(never.closeStdin({ signal: abort.signal }), { name: "AbortError" });
  assert(!stuck.closed());
});

test("options that do not fit together are refused before anything is sent", async () => {
  const r = reader();
  const box = await r.heaven.sandboxes.get("s");
  const plain = await box.exec("cat", { wait: false });
  const sent = r.seen.length;
  for (const call of [() => plain.writeStdin("x"), () => plain.closeStdin(), () => plain.stdinStatus()]) await assert.rejects(call(), { code: "invalid_request", field: "stdin_open" });
  const wrong = [{ stdinOpen: true }, { stdinOpen: true, wait: false, stdin: "" }, { stdinTimeoutSeconds: 5, wait: false }, { stdin: "x", stdinTimeoutSeconds: 5 }];
  for (const options of wrong) await assert.rejects(box.exec("cat", options), TypeError);
  assert.equal(r.seen.length, sent);
  const cat = await r.start();
  await assert.rejects(cat.writeStdin("x", { offset: -1 }), RangeError);
  await assert.rejects(cat.closeStdin({ offset: 0.5 }), RangeError);
  assert.equal(r.inputs().length, 0);
});

test("an older sandbox or site refuses live input, and nothing runs instead", async () => {
  for (const [reply, expected] of [
    [refusal(409, "sandbox_outdated"), { code: "sandbox_outdated" }],
    [refusal(400, "invalid_request", { field: "stdin_open" }), { code: "invalid_request", field: "stdin_open" }],
  ] as [Reply, object][]) {
    const { heaven, seen } = serve(r => r.method === "GET" ? sandbox("running") : reply);
    const box = await heaven.sandboxes.get("s");
    await assert.rejects(box.exec("cat", { stdinOpen: true, wait: false }), expected);
    assert.equal(seen.length, 2);
  }
});

test("a command that waited too long for input is cancelled, whatever its exit code", async () => {
  for (const exit_code of [143, 0]) {
    const replies = [sandbox("running"), job("running"), job("cancelled", { exit_code, stderr: "its input stopped arriving.\n" })];
    const { heaven } = serve(() => replies.shift()!);
    const started = await (await heaven.sandboxes.get("s")).exec("cat", { stdinOpen: true, stdinTimeoutSeconds: 1, wait: false });
    const { state, exitCode } = await started.wait();
    assert.deepEqual([state, exitCode], ["cancelled", exit_code]);
  }
  const { heaven } = serve(r => r.method === "GET" && r.url.pathname === "/v2/sandboxes/s" ? sandbox("running") : job(r.method === "GET" ? "cancelled" : "running"));
  const started = await (await heaven.sandboxes.get("s")).exec("cat", { stdinOpen: true, wait: false });
  await assert.rejects(started.wait(), { name: "SandboxFailed", code: "job_failed", state: "cancelled" });
});
