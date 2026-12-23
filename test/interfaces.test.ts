// Arguments, names, references and pages.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { follow, sorted } from "../examples/process.ts";
import { running } from "../examples/shared.ts";
import { HeavenError, SandboxAborted, SandboxFailed, type SandboxJob, type SandboxJobReference, SandboxTimeout } from "../src/index.ts";
import { clock, job, refusal, sandbox, serve, type Reply } from "./server.ts";

function script(...replies: Reply[]) {
  return serve(() => replies.shift() ?? refusal(500, "not_scripted"));
}

test("bash hands every argument on as it is", async () => {
  const { heaven, seen } = serve(r => r.method === "GET" ? sandbox("running") : job("finished"));
  const box = await heaven.sandboxes.get("s");
  const words = ["", " ", "a b", "it's", "''", "'", '"$HOME"', "`id`", "$(id)", "*", "~", "a\\", "\\n", "\n", "\t", ";", "&&", "|", ">x", "#", "!!", "{a,b}", "A=b", "-n", "--", "é"];
  await box.execArgv(["printf", "%s\\0", ...words], { cwd: "/tmp", timeoutMs: 1000 });
  assert.equal(seen[1]!.json.cwd, "/tmp");
  assert.deepEqual(execFileSync("bash", ["-c", seen[1]!.json.command]).toString().split("\0").slice(0, -1), words);

  // One word is a program's name, never a command line, an assignment or a keyword.
  for (const word of ["true; echo no", "A=b", "if", "it's", ""]) {
    await box.execArgv([word]);
    const { command } = seen.at(-1)!.json;
    assert.equal(execFileSync("bash", ["-c", `set -- ${command}; printf '%s:%s' "$#" "$1"`]).toString(), `1:${word}`);
    assert.throws(() => execFileSync("bash", ["-c", command], { stdio: "ignore" }), { status: 127 });
  }

  const sent = seen.length;
  for (const bad of [[], ["a", "b\0c"], ["\0"], "ls -l", ["a", 1], undefined]) {
    await assert.rejects(box.execArgv(bad as string[]), { code: "invalid_request", field: "command", message: /Nothing was sent\.$/ });
  }
  assert.equal(seen.length, sent);
});

test("getOrCreate takes the sandbox that is there as it is", async () => {
  for (const state of ["running", "paused", "stopped", "queued"]) {
    const { heaven, paths } = script(sandbox(state));
    const { sandbox: box, created } = await heaven.sandboxes.getOrCreate("web", { size: "large" });
    assert.deepEqual([box.state, created], [state, false]);
    assert.deepEqual(paths(), ["GET /v2/sandboxes/web"]);
  }
  // An ID is not a name.
  await assert.rejects(script(sandbox("running")).heaven.sandboxes.getOrCreate("s"), { code: "invalid_request", field: "name" });
});

test("getOrCreate creates only after not_found, and looks once more when someone was faster", async () => {
  const missing = refusal(404, "not_found"), taken = refusal(409, "name_taken");
  const made = script(missing, sandbox("running"));
  const { sandbox: box, created } = await made.heaven.sandboxes.getOrCreate("web", { size: "small", idempotencyKey: "k" });
  assert.deepEqual([box.id, created], ["s", true]);
  assert.deepEqual([made.seen[1]!.json, made.seen[1]!.headers.get("idempotency-key")], [{ name: "web", size: "small" }, "k"]);

  const raced = script(missing, taken, sandbox("starting", { sandbox: "other" }));
  const result = await raced.heaven.sandboxes.getOrCreate("web");
  assert.deepEqual([result.sandbox.id, result.sandbox.state, result.created], ["other", "starting", false]);
  assert.deepEqual(raced.paths(), ["GET /v2/sandboxes/web", "POST /v2/sandboxes", "GET /v2/sandboxes/web"]);

  // A snapshot can have the name.
  const snapshot = script(missing, taken, missing);
  await assert.rejects(snapshot.heaven.sandboxes.getOrCreate("web"), { code: "name_taken" });
  assert.equal(snapshot.seen.length, 3);
  const refused = script(refusal(403, "permission_missing", { permission: "status" }));
  await assert.rejects(refused.heaven.sandboxes.getOrCreate("web"), { code: "permission_missing", permission: "status" });
  assert.equal(refused.seen.length, 1);
  const strict = script(taken);
  await assert.rejects(strict.heaven.sandboxes.create({ name: "web" }), { code: "name_taken" });
  assert.equal(strict.seen.length, 1);
});

/** One project as every client sees it: one sandbox by name, which does not start by itself. */
function shared(state = "queued") {
  let made = 0;
  const project = { state, onWait: () => {} };
  const answer = (r: { method: string; url: URL }): Reply => {
    if (r.method === "DELETE") return sandbox("deleted");
    if (r.method === "POST" && r.url.pathname === "/v2/sandboxes") {
      if (made++) return refusal(409, "name_taken");
    } else if (!made) {
      return refusal(404, "not_found");
    }
    if (r.url.pathname.startsWith("/v2/runs/")) project.onWait();
    return sandbox(project.state);
  };
  const clients = [serve(answer), serve(answer)] as const;
  return { project, clients, deletes: () => clients.flatMap(c => c.paths()).filter(p => p.startsWith("DELETE")) };
}

test("a creator that gives up leaves the sandbox to the others, and says that it can cost money", async (t) => {
  clock(t);
  const kept = /Sandbox s was not deleted, because another program can use it by now\. It can still run and cost money\./;
  const mine = new Error("the user left");

  const { project, clients: [a, b], deletes } = shared();
  const abort = new AbortController();
  project.onWait = () => abort.abort(mine);
  await assert.rejects(a.heaven.sandboxes.getOrCreate("web", { signal: abort.signal, idempotencyKey: "k" }), (err: unknown) => {
    assert(err instanceof SandboxAborted && err instanceof HeavenError);
    assert.deepEqual([err.name, err.code, err.sandbox, err.run, err.idempotencyKey, err.handle?.id, err.cause], ["AbortError", "aborted", "s", "r", "k", "s", mine]);
    assert.match(err.message, kept);
    return true;
  });
  const other = await b.heaven.sandboxes.getOrCreate("web");
  assert.deepEqual([other.sandbox.id, other.sandbox.state, other.created], ["s", "queued", false]);
  project.state = "running";
  assert.equal((await other.sandbox.wait()).state, "running");
  assert.deepEqual(deletes(), []);

  const slow = shared();
  await assert.rejects(slow.clients[0].heaven.sandboxes.getOrCreate("web", { timeoutMs: 2000 }), (err: unknown) => {
    assert(err instanceof SandboxTimeout);
    assert.match(err.message, kept);
    assert.equal((err.handle as { id: string }).id, "s");
    return true;
  });
  assert.deepEqual(slow.deletes(), []);

  // A read that Heaven refuses, and a start that failed by itself.
  const refused = script(refusal(404, "not_found"), sandbox("queued"), refusal(403, "permission_missing"));
  await assert.rejects(refused.heaven.sandboxes.getOrCreate("web"), { code: "permission_missing", sandbox: "s", run: "r", message: kept });
  const failed = script(refusal(404, "not_found"), sandbox("queued"), sandbox("failed"));
  await assert.rejects(failed.heaven.sandboxes.getOrCreate("web"), SandboxFailed);
  assert(![...refused.paths(), ...failed.paths()].some(p => p.startsWith("DELETE")));

  // Before anything was asked for there is nothing to explain.
  const early = script(refusal(404, "not_found"));
  await assert.rejects(early.heaven.sandboxes.getOrCreate("web", { signal: AbortSignal.abort(mine) }), mine);
  assert(!early.paths().some(p => p.startsWith("POST")));

  // Heaven never answered: nobody knows whether it is there.
  const hung = new AbortController();
  const silent = serve(r => r.method === "GET" ? refusal(404, "not_found") : (hung.abort(), "hang"));
  await assert.rejects(silent.heaven.sandboxes.getOrCreate("web", { signal: hung.signal }), (err: unknown) => {
    assert(err instanceof SandboxAborted);
    assert.deepEqual([err.handle, err.idempotencyKey], [undefined, silent.seen[1]!.headers.get("idempotency-key")]);
    assert.match(err.message, /"web" can exist, run and cost money/);
    return true;
  });
  // Without a wait there is nothing to give up.
  const detached = shared();
  assert.equal((await detached.clients[0].heaven.sandboxes.getOrCreate("web", { wait: false })).sandbox.state, "queued");
  // create alone still cleans up after itself.
  await assert.rejects(shared().clients[0].heaven.sandboxes.create({ timeoutMs: 1000 }), /so it was deleted/);
});

test("the shared example waits, resumes or starts, and discards nothing", async (t) => {
  clock(t);
  const cases: [string, string[], string[]][] = [
    ["starting", ["running"], []],
    ["pausing", ["paused", "running"], ["POST /v2/sandboxes/s/resume"]],
    ["paused", ["running"], ["POST /v2/sandboxes/s/resume"]],
    ["stopped", ["running"], ["POST /v2/sandboxes/s/start"]],
  ];
  for (const [state, later, changes] of cases) {
    const states = [state, ...later];
    const { heaven, paths, seen } = serve(() => sandbox(states.length > 1 ? states.shift()! : states[0]!));
    assert.equal((await running(heaven, "web")).state, "running", state);
    assert.deepEqual(paths().filter(p => !p.startsWith("GET")), changes);
    assert(seen.every(r => !r.json?.discard_memory));
  }
  await assert.rejects(running(script(sandbox("failed")).heaven, "web"), /is failed/);
});

test("a reference is plain JSON, and goes on after the output that was used", async (t) => {
  clock(t);
  const first = script(sandbox("running"), job("running", { stdout: "seen", next: "4" }));
  const started = await (await first.heaven.sandboxes.get("s")).exec("make", { wait: false });
  // The job has output that nobody used yet, so nothing is skipped by itself.
  assert.equal(JSON.stringify(started.reference()), '{"sandbox":"s","job":"j"}');
  const saved = JSON.stringify(started.reference("2"));
  assert.equal(saved, '{"sandbox":"s","job":"j","after":"2"}');

  const { heaven, paths } = serve(r => {
    if (!r.url.pathname.endsWith("/logs")) return job("finished", { exit_code: 3 });
    return r.url.searchParams.get("after") === "2" ? job("finished", { stdout: "en", stderr: "bad", next: "7", stdout_bytes: 4, stderr_bytes: 3 }) : refusal(500, "not_scripted");
  });
  const resumed = await heaven.sandboxes.job(JSON.parse(saved));
  assert.equal(resumed.after, "2");
  assert.deepEqual(resumed.reference(), JSON.parse(saved));
  const printed: string[] = [], references: SandboxJobReference[] = [];
  const ended = await follow(heaven, saved, (...parts) => printed.push(...parts.map(p => Buffer.from(p).toString())), async (next) => void references.push(JSON.parse(next)));
  assert.deepEqual([ended.state, ended.exitCode, printed], ["finished", 3, ["en", "bad"]]);
  assert.deepEqual(references, [{ sandbox: "s", job: "j", after: "7" }]);
  // Only the command is read, so the key needs no status permission.
  assert.deepEqual(new Set(paths()), new Set(["GET /v2/sandboxes/s/jobs/j", "GET /v2/sandboxes/s/jobs/j/logs?after=2&wait_seconds=20"]));
  assert.equal(resumed.sandboxId, "s");
  assert.throws(() => resumed.sandbox, { code: "invalid_request", sandbox: "s", message: /get\(job\.sandboxId\)/ });
  assert.equal(started.sandbox.id, "s");
  assert.doesNotThrow(() => JSON.stringify(resumed));

  // No cursor is the start, however another language writes it.
  for (const after of ["", ',"after":null', ',"after":""']) {
    const job = await heaven.sandboxes.job(JSON.parse(`{"sandbox":"s","job":"j"${after}}`));
    assert.deepEqual([job.after, job.reference(null), job.reference("")], [undefined, { sandbox: "s", job: "j" }, { sandbox: "s", job: "j" }]);
  }
  const sent = paths().length;
  // Only a missing cursor is the start. Another falsy value is a mistake, and must not read everything again.
  const wrong = [0, 4, false, true, NaN, {}] as unknown as string[];
  for (const bad of [null, {}, { sandbox: "s" }, { sandbox: "s", job: "../x" }, ...wrong.map(after => ({ sandbox: "s", job: "j", after }))]) {
    await assert.rejects(heaven.sandboxes.job(bad as unknown as SandboxJobReference), { code: "invalid_request" });
  }
  assert.equal(paths().length, sent);
  const box = started.sandbox;
  const before = first.seen.length;
  for (const after of wrong) {
    const refused = { code: "invalid_request", field: "after" };
    await assert.rejects(box.logs("j", after), refused);
    await assert.rejects(started.stream(after).next(), refused);
    assert.throws(() => started.reference(after), refused);
  }
  assert.equal(first.seen.length, before);
});

test("a job stays with the sandbox that the answer names, whatever the reference called it", async (t) => {
  clock(t);
  const ID = "/v2/sandboxes/s/jobs/j";
  const { heaven, paths } = serve(r => {
    if (r.url.pathname.endsWith("/input")) return { json: { sandbox: "s", job: "j", offset: 0, closed: false } };
    return job(r.url.pathname === ID || r.url.pathname.endsWith("/logs") ? "finished" : "running", { next: "0" });
  });
  const command = await heaven.sandboxes.job({ sandbox: "web", job: "j", after: "0" });
  assert.deepEqual([command.sandboxId, command.reference()], ["s", { sandbox: "s", job: "j", after: "0" }]);
  assert.equal((await command.wait()).sandboxId, "s");
  for await (const _ of command.stream()); // Reads the log once.
  await command.stdinStatus();
  assert.equal((await command.cancel()).sandboxId, "s");
  assert.deepEqual(paths(), ["GET /v2/sandboxes/web/jobs/j", `GET ${ID}?wait_seconds=20`, `GET ${ID}/logs?after=0&wait_seconds=20`, `POST ${ID}/input`, `POST ${ID}/cancel`, `GET ${ID}?wait_seconds=20`]);

  const { heaven: vague } = serve(() => job("running", { sandbox: undefined }));
  await assert.rejects(vague.sandboxes.job({ sandbox: "web", job: "j" }), { code: "no_answer", message: "Heaven's answer does not say which sandbox the command is in. Try again in a moment." });
});

/** Follow a command whose log answers are these, from `after`. */
async function followed(after: string | null | undefined, ...replies: Reply[]) {
  const server = script(job("running"), ...replies);
  const started = await server.heaven.sandboxes.job({ sandbox: "s", job: "j", after });
  const chunks: SandboxJob[] = [];
  const error = await (async () => { for await (const chunk of started.stream()) chunks.push(chunk); })().then(() => undefined, (err: unknown) => err);
  return { chunks, error, asked: server.seen.slice(1).map(r => r.url.searchParams.get("after")), seen: server.seen };
}

test("output that is missing is reported, also when nothing came with it", async (t) => {
  clock(t);
  // A saved result does not say where its missing part was.
  const terminal = await followed("5", job("finished", { truncated: true, next: "90", stdout_bytes: 60, stderr_bytes: 30 }));
  assert.deepEqual(terminal.chunks.map(c => [c.truncated, c.stdout, c.next]), [[true, "", "90"]]);
  assert.deepEqual([terminal.error, terminal.asked], [undefined, ["5"]]);

  // An older guest repeats the flag. One loss is reported once.
  const repeated = await followed(undefined, job("running", { truncated: true, stdout: "ab", next: "9" }), job("running", { truncated: true, next: "9" }),
    job("finished", { truncated: true, next: "9", stdout_bytes: 9 }));
  assert.deepEqual(repeated.chunks.map(c => [c.truncated, c.stdout]), [[true, "ab"]]);

  // The cursor shows a gap that the answer does not mention.
  const gap = await followed("2", job("running", { stdout: "cd", next: "8" }), job("finished", { stdout: "i", next: "9", stdout_bytes: 9 }));
  assert.deepEqual(gap.chunks.map(c => [c.truncated, c.stdout]), [[true, "cd"], [false, "i"]]);

  // The result of a command with live output has it too.
  const live = script(sandbox("running"), job("running"), job("finished", { stdout: "ab", next: "2", stdout_bytes: 9 }), job("finished", { truncated: true, next: "9", stdout_bytes: 9 }));
  const result = await (await live.heaven.sandboxes.get("s")).exec("make", { onStdout: () => {} });
  assert.deepEqual([result.stdout, result.truncated], ["ab", true]);
});

test("a cursor that goes back neither repeats output nor spins", async (t) => {
  clock(t);
  for (const next of ["3", "5"]) {
    const back = await followed("5", job("running", { stdout: "old", next }));
    assert(back.error instanceof HeavenError);
    assert.deepEqual([back.error.code, back.error.job, back.chunks, back.asked], ["no_answer", "j", [], ["5"]]);
  }
  // Behind and empty while it runs: the same place again, at the pace of a poll.
  const behind = await followed("5", job("running", { next: "3" }), job("running", { next: "0" }), job("finished", { stdout: "f", next: "6", stdout_bytes: 6 }));
  assert.deepEqual([behind.error, behind.asked, behind.chunks.map(c => [c.stdout, c.truncated])], [undefined, ["5", "5", "5"], [["f", false]]]);
  assert(behind.seen[2]!.at - behind.seen[1]!.at >= 250 && behind.seen[3]!.at - behind.seen[2]!.at >= 250);
  // Ended behind what was read: the rest is lost, and the cursor stays.
  const lost = await followed("5", job("finished", { next: "3", stdout_bytes: 3 }));
  assert.deepEqual([lost.asked, lost.chunks.map(c => [c.truncated, c.next])], [["5"], [[true, "5"]]]);
  // null and "" are the start.
  for (const start of [null, ""]) assert.deepEqual((await followed(start, job("finished", { stdout: "a", next: "1", stdout_bytes: 1 }))).asked, [null]);
});

test("a handoff in the middle of a character keeps its bytes", async (t) => {
  clock(t);
  const output = Buffer.from("aé!");
  const { heaven } = serve(r => {
    if (!r.url.pathname.endsWith("/logs")) return job("finished");
    const from = Number(r.url.searchParams.get("after") ?? 0), part = output.subarray(from, from + 2);
    return job(from + 2 < output.length ? "running" : "finished", { encoding: "base64", stdout: part.toString("base64"), next: `${from + part.length}`, stdout_bytes: output.length });
  });
  const bytes: Buffer[] = [];
  let saved = '{"sandbox":"s","job":"j"}';
  const stop = new Error("the first program ends");
  await assert.rejects(follow(heaven, saved, (out) => bytes.push(Buffer.from(out)), async (next) => { saved = next; throw stop; }), stop);
  assert.deepEqual(JSON.parse(saved), { sandbox: "s", job: "j", after: "2" });
  await follow(heaven, saved, (out) => bytes.push(Buffer.from(out)), async () => {});
  assert.equal(Buffer.concat(bytes).toString(), "aé!");

  // Output that ends inside a character says so in the text as well.
  const cut = await followed(undefined, job("finished", { encoding: "base64", stdout: Buffer.from([97, 0xc3]).toString("base64"), next: "2", stdout_bytes: 2 }));
  assert.deepEqual(cut.chunks.map(c => c.stdout), ["a", "\ufffd"]);
});

test("iterating over the sandboxes asks for a page only when it needs one", async () => {
  const page = (id: string, next_cursor: string | null) => ({ json: { sandboxes: [sandbox("running", { sandbox: id }).json], next_cursor } });
  const { heaven, seen } = script(page("a", "2"), page("b", "3"), page("c", null));
  for await (const box of heaven.sandboxes.iterate({ labels: { team: "web" } })) if (box.id === "b") break;
  assert.deepEqual(seen.map(r => Object.fromEntries(r.url.searchParams)), [{ label: "team:web", limit: "200" }, { label: "team:web", limit: "200", cursor: "2" }]);
});

test("the example sorts with a program that reads until its input ends", async () => {
  let input = "", state = "finished", name = "j";
  const { heaven, seen } = serve(r => {
    if (r.url.pathname === "/v2/sandboxes/s") return sandbox("running");
    if (r.url.pathname.endsWith("/exec")) return job("running", { job: name });
    if (!r.url.pathname.endsWith("/input")) return job(state, { exit_code: 0, stdout: input.trim().split("\n").sort((a, b) => +a - +b).join("\n") + "\n" });
    input += Buffer.from(r.json.data, "base64");
    return { json: { sandbox: "s", job: "j", offset: input.length, closed: r.json.end } };
  });
  assert.deepEqual(await sorted(await heaven.sandboxes.get("s"), [30, 4, 100]), [4, 30, 100]);
  assert.deepEqual(seen[1]!.json, { command: "'sort' '-n'", stdin_open: true, stdin_timeout_seconds: 60 });
  // Cancelled because its input stopped, although it exited with 0.
  [input, state, name] = ["", "cancelled", "k"];
  await assert.rejects(sorted(await heaven.sandboxes.get("s"), [1]), /sort is cancelled with exit code 0/);
});
