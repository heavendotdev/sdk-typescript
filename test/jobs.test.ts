// The commands of a sandbox, going on with one, and the time that one may run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Sandbox, SandboxFailed, type SandboxExecOptions, SandboxJob, type SandboxJobSummary } from "../src/index.ts";
import { clock, job, refusal, sandbox, serve, type Reply, type Seen } from "./server.ts";

const JOBS = "/v2/sandboxes/s/jobs";
const at = "2026-12-22T10:00:00Z";
const page = (ids: string[], more: object): Reply => ({ json: { sandbox: "s", jobs: ids.map(id => ({ job: id, submitted_at: at, expired: id === "old" })), ...more } });
const ids = async (jobs: AsyncIterable<SandboxJobSummary>) => {
  const list: string[] = [];
  for await (const { id } of jobs) list.push(id);
  return list;
};

/** A running sandbox whose other requests go to `answer`. */
async function box(answer: (r: Seen, n: number) => Reply) {
  let n = 0;
  const { heaven, seen, paths } = serve(r => r.url.pathname === "/v2/sandboxes/s" ? sandbox("running") : answer(r, ++n));
  return { box: await heaven.sandboxes.get("s"), sent: () => seen.slice(1), paths: () => paths().slice(1) };
}

test("the list reads every page, also after an empty one, and stops when the caller does", async () => {
  const pages: Record<string, Reply> = {
    first: page(["c", "b"], { next_cursor: "2" }), 2: page([], { next_cursor: "3" }), 3: page(["old"], { next_cursor: null }),
  };
  const all = await box(r => pages[r.url.searchParams.get("cursor") ?? "first"]!);
  const list: SandboxJobSummary[] = [];
  for await (const item of all.box.jobs.list()) list.push(item);
  assert.deepEqual(list, [{ id: "c", submittedAt: at, expired: false }, { id: "b", submittedAt: at, expired: false }, { id: "old", submittedAt: at, expired: true }]);
  assert.deepEqual(all.paths(), [`GET ${JOBS}?limit=200`, `GET ${JOBS}?limit=200&cursor=2`, `GET ${JOBS}?limit=200&cursor=3`]);
  for await (const { id } of all.box.jobs.list()) if (id === "b") break;
  assert.equal(all.sent().length, 4);
  all.box.jobs.list(); // Nothing is asked for before it is used.
  assert.equal(all.sent().length, 4);

  const refused = await box(() => refusal(403, "permission_missing", { permission: "logs" }));
  await assert.rejects(ids(refused.box.jobs.list()), { code: "permission_missing", permission: "logs", sandbox: "s" });
  const abort = new AbortController();
  const slow = await box((_, n) => n === 1 ? pages.first! : (setImmediate(() => abort.abort()), "hang"));
  await assert.rejects(ids(slow.box.jobs.list({ signal: abort.signal })), { name: "AbortError" });
});

test("a list of commands that goes round, or that leaves out what it lists, is an error and not a short list", async () => {
  for (const [round, asked] of [[["2", "2"], 2], [["2", "3", "2"], 3]] as const) {
    const { box: s, sent } = await box((_, n) => page([`j${n}`], { next_cursor: round[n - 1] }));
    await assert.rejects(ids(s.jobs.list()), { code: "no_answer", message: /already read, so the list is not complete/ });
    assert.equal(sent().length, asked);
  }
  for (const json of [{ sandbox: "s", next_cursor: null }, { jobs: null }, { jobs: [{ submitted_at: at, expired: false }] }, { jobs: [{ job: "../x", submitted_at: at, expired: false }] }]) {
    await assert.rejects(ids((await box(() => ({ json }))).box.jobs.list()), { code: "no_answer" }, JSON.stringify(json));
  }
});

test("a command that is found by its ID goes on after the saved cursor, and is never run again", async (t) => {
  clock(t);
  const { box: s, sent, paths } = await box(r => {
    if (!r.url.pathname.endsWith("/logs")) return job(r.url.searchParams.has("wait_seconds") ? "finished" : "running", { exit_code: 3 });
    const from = Number(r.url.searchParams.get("after") ?? 0);
    return job("finished", { exit_code: 3, stdout: "seen".slice(from), next: "4", stdout_bytes: 4 });
  });
  const read = async (command: SandboxJob, after?: string | null) => {
    let text = "";
    for await (const { stdout } of after === undefined ? command.stream() : command.stream(after)) text += stdout;
    return text;
  };
  const command = await s.jobs.get("j", { after: "2" });
  assert(command instanceof SandboxJob);
  assert.deepEqual([command.state, command.after, command.sandboxId, command.sandbox], ["running", "2", "s", s]);
  assert.deepEqual(command.reference(), { sandbox: "s", job: "j", after: "2" });
  assert.equal(await read(command), "en");
  // The cursor stays with the command, and another one can still be asked for.
  const ended = await command.wait();
  assert.deepEqual([ended.exitCode, ended.after], [3, "2"]);
  assert.equal(await read(ended), "en");
  assert.equal(await read(ended, ""), "seen");
  assert.deepEqual(paths(), [
    `GET ${JOBS}/j`, `GET ${JOBS}/j/logs?after=2&wait_seconds=20`, `GET ${JOBS}/j?wait_seconds=20`, `GET ${JOBS}/j/logs?after=2&wait_seconds=20`, `GET ${JOBS}/j/logs?wait_seconds=20`,
  ]);
  for (const after of [undefined, null, ""]) assert.equal((await s.jobs.get("j", { after })).after, undefined);

  const before = sent().length;
  await assert.rejects(s.jobs.get("../j"), { code: "invalid_request" });
  await assert.rejects(s.jobs.get("j", { after: 0 as unknown as string }), { code: "invalid_request", field: "after" });
  assert.equal(sent().length, before);
  const gone = await box(() => refusal(404, "not_found"));
  await assert.rejects(gone.box.jobs.get("j"), { code: "not_found", job: "j" });
});

test("a time limit for the command is sent with it, apart from the other two", async () => {
  const limits: SandboxExecOptions = { executionTimeoutSeconds: 86400, timeoutMs: 5000, wait: false };
  for (const [start, body] of [
    [(s: Sandbox) => s.exec("make", limits), { command: "make", execution_timeout_seconds: 86400 }],
    [(s: Sandbox) => s.execArgv(["make"], { ...limits, executionTimeoutSeconds: 1, stdinOpen: true, stdinTimeoutSeconds: 60 }),
      { command: "'make'", execution_timeout_seconds: 1, stdin_open: true, stdin_timeout_seconds: 60 }],
    [(s: Sandbox) => s.exec("make", { timeoutMs: 5000, wait: false }), { command: "make" }],
  ] as const) {
    const { box: s, sent } = await box(() => job("running"));
    await start(s);
    assert.deepEqual(sent().map(r => r.json), [body]);
  }
  // A mistake must not run the command without its limit.
  const { box: s, sent } = await box(() => job("running"));
  for (const wrong of [0, -1, 0.5, 86401, NaN, Infinity, "60", null]) {
    const options = { ...limits, executionTimeoutSeconds: wrong as number };
    for (const call of [s.exec("make", options), s.execArgv(["make"], options)]) {
      await assert.rejects(call, { code: "invalid_request", field: "execution_timeout_seconds", message: /Nothing was sent\.$/ });
    }
  }
  assert.equal(sent().length, 0);
});

test("a command that reached its time limit says so in its state, and is only an error without an exit code", async (t) => {
  clock(t);
  const reason = { code: "execution_timeout", message: "The command reached its time limit." };
  for (const exit_code of [0, 143, null]) {
    const over = job("cancelled", { exit_code, reason, stdout: "ok 1\n", stdout_bytes: 5, next: "5" });
    const long = job("cancelled", { exit_code, reason, stdout: "ok", stdout_bytes: 5, next: "5", truncated: true });
    const waits: Record<string, [(s: Sandbox) => Promise<SandboxJob>, Reply?]> = {
      "in the first answer": [s => s.exec("make", { executionTimeoutSeconds: 1 }), over],
      "after a wait": [s => s.exec("make", { executionTimeoutSeconds: 1 })],
      "with arguments": [s => s.execArgv(["make"], { executionTimeoutSeconds: 1 })],
      "with live output": [s => s.exec("make", { executionTimeoutSeconds: 1, onStdout: () => {} })],
      "with a long output": [s => s.exec("make", { executionTimeoutSeconds: 1 }), long],
      "from its handle": [async s => (await s.exec("make", { executionTimeoutSeconds: 1, wait: false })).wait()],
      "from its ID": [async s => (await s.jobs.get("j")).wait()],
    };
    for (const [how, [wait, first]] of Object.entries(waits)) {
      const { box: s } = await box(r => r.method === "POST" ? first ?? job("running") : over);
      const ended = await wait(s).catch((err: unknown) => {
        assert(exit_code === null && err instanceof SandboxFailed && err.handle instanceof SandboxJob, how);
        assert.deepEqual([err.code, err.state, err.job, err.message], ["job_failed", "cancelled", "j", "Command j has no exit code. The command reached its time limit."], how);
        return err.handle;
      });
      if (exit_code === null) await assert.rejects(wait(s), SandboxFailed, how);
      assert.deepEqual([ended.state, ended.reason, ended.exitCode, ended.stdout], ["cancelled", reason, exit_code ?? undefined, "ok 1\n"], how);
    }
    // What is only read is shown as it is.
    const { box: s } = await box(() => over);
    for (const read of [await s.jobs.get("j"), await s.result("j"), await (await s.jobs.get("j")).cancel()]) {
      assert.deepEqual([read.state, read.reason?.code, read.exitCode], ["cancelled", "execution_timeout", exit_code ?? undefined]);
    }
  }
});
