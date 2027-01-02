// Every operation of Heaven's API as this SDK's own methods use it. The
// examples in contract.json come from the API's description. A new operation
// fails here until a method uses it or UNUSED names it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as contract from "../src/contract.ts";
import * as sdk from "../src/index.ts";
import { type Sandbox, type SandboxJob, type SandboxJobSummary, type Sandboxes } from "../src/index.ts";
import { clock, serve, type Reply, type Seen } from "./server.ts";

interface Example {
  operation: string;
  name: string;
  ids: Record<string, string>;
  fields: any;
  request: { method: string; path: string; query: object; body?: object; content?: string };
  status: number;
  answer?: any;
  answer_bytes?: string;
}

interface Refused {
  name: string;
  status: number;
  answer: { error: any };
  known: boolean;
  again: boolean;
}

const examples: { operations: { operation: string; answer: string; idempotency: string }[]; cases: Example[]; refusals: Refused[] } =
  JSON.parse(readFileSync(new URL("./contract.json", import.meta.url), "utf8"));

/** The SDK has no method for these. */
const UNUSED = ["templates", "feedback"];

interface Use {
  api: Sandboxes;
  ids: any;
  /** A handle to work with, read before the request that the example is about. */
  box: () => Promise<Sandbox>;
  job: () => Promise<SandboxJob>;
  key: { idempotencyKey: string };
}

const binary = (text: string) => new Uint8Array(Buffer.from(text, "base64"));

/** The API's names as the options of a method. */
const options = (fields: object): any =>
  Object.fromEntries(Object.entries(fields).map(([name, value]) => [name.replace(/_(\w)/g, (_, letter) => letter.toUpperCase()), value]));

const CALLS: Record<string, (use: Use, fields: any, example: Example) => Promise<unknown>> = {
  project_info: ({ api }) => api.project(),
  wallet: ({ api }) => api.wallet(),
  list: ({ api }, f) => api.list({ state: f.state?.split(","), labels: f.label && Object.fromEntries([f.label.split(":")]) }),
  status: ({ api, ids }) => api.get(ids.sandbox),
  run: ({ api, ids }) => api.getRun(ids.run),
  create: ({ api, key }, f) => api.create({ ...options(f), ...key, wait: false }),
  fork: async ({ box, key }, f) => (await box()).fork({ ...options(f), ...key, wait: false }),
  start: async ({ box, key }, f) => (await box()).start({ ...options(f), ...key, wait: false }),
  stop: async ({ box, key }, f) => (await box()).stop({ ...options(f), ...key, wait: false }),
  pause: async ({ box, key }, f) => (await box()).pause({ ...options(f), ...key, wait: false }),
  resume: async ({ box, key }, f) => (await box()).resume({ ...options(f), ...key, wait: false }),
  update: async ({ box, key }, f) => (await box()).update(options(f), key),
  cancel: async ({ box, key }) => (await box()).cancel(key),
  delete: async ({ box, key }, f) => (await box()).delete({ ...key, wait: f.wait_seconds !== undefined }),
  storage: async ({ box }) => (await box()).storage(),
  snapshot: async ({ box, key }, f) => (await box()).snapshot(f.snapshot, key),
  snapshots: ({ api }) => api.snapshots(),
  delete_snapshot: ({ api, ids, key }) => api.deleteSnapshot(ids.snapshot, key),
  exec: async ({ box, key }, f) => (await box()).exec(f.command, {
    ...options(f), stdin: f.encoding === "base64" ? binary(f.stdin) : f.stdin, wait: f.wait_seconds !== undefined, ...key,
  }),
  result: async ({ box, ids }) => (await box()).result(ids.job),
  jobs: async ({ box }) => {
    const list: SandboxJobSummary[] = [];
    for await (const item of (await box()).jobs.list()) list.push(item);
    return list;
  },
  logs: async ({ job }, f) => (await (await job()).stream(f.after).next()).value,
  cancel_job: async ({ job }, f) => (await job()).cancel({ force: f.force, wait: false }),
  input: async ({ job }, { data, offset }) => {
    const command = await job();
    if (data === undefined) return command.closeStdin({ offset });
    return data === "" ? command.stdinStatus() : command.writeStdin(binary(data), { offset });
  },
  upload: async ({ box, key }, f, { request }) => (await box()).writeFile(f.path, binary(request.content!), key),
  download: async ({ box }, f) => (await box()).readFile(f.path),
  transfer: async ({ box }, f) => (await box()).transfer(f.transfer, f.run, f.data && binary(f.data)),
  preview: async ({ box, key }, f) => (await box()).preview(f.port, { ...options(f), ...key }),
  previews: async ({ box }) => (await box()).previews(),
  withdraw: async ({ box, key }, f) => (await box()).withdraw(f.name, f.revision, key),
  fs_list: async ({ box }, f) => (await box()).fs.list(f.path),
  fs_search: async ({ box }, f) => (await box()).fs.search(f.path, f.query),
  fs_stat: async ({ box }, f) => (await box()).fs.stat(f.path),
  fs_exists: async ({ box }, f) => (await box()).fs.exists(f.path),
  fs_mkdir: async ({ box, key }, f) => (await box()).fs.mkdir(f.path, { parents: f.parents, ...key }),
  fs_remove: async ({ box, key }, f) => (await box()).fs.remove(f.path, key),
  fs_rename: async ({ box, key }, f) => (await box()).fs.rename(f.path, f.to, key),
  fs_edit: async ({ box, key }, f) => (await box()).fs.edit(f.path, options(f), key),
};

/** What a method makes of each kind of answer. The others are returned as they are. */
const RESULTS: Record<string, (result: any, answer: any) => [unknown, unknown]> = {
  Sandbox: (box, answer) => [box.status, answer],
  SandboxPage: (boxes, answer) => [boxes.map((box: Sandbox) => box.status), answer.sandboxes],
  Job: (job, answer) => [
    [job.id, job.sandboxId, job.state, job.reason ?? null, job.exitCode ?? null, Buffer.from(job.stdoutRaw), Buffer.from(job.stderrRaw), job.truncated, job.next],
    [answer.job, answer.sandbox, answer.state, answer.reason, answer.exit_code, ...[answer.stdout, answer.stderr].map(text => Buffer.from(text, answer.encoding)), answer.truncated, answer.next],
  ],
  JobPage: (list, answer) => [list, answer.jobs.map((item: any) => ({ id: item.job, submittedAt: item.submitted_at, expired: item.expired }))],
  InputResult: (input, { offset, closed }) => [input, { offset, closed }],
  SnapshotList: (snapshots, answer) => [snapshots, answer.snapshots],
  PreviewList: (previews, answer) => [previews, answer.previews],
  WithdrawResult: (withdrawn, answer) => [withdrawn, answer.withdrawn],
  UploadResult: (size, answer) => [size, answer.bytes],
  TransferResult: (step, answer) => [step, { ...answer, data: answer.data && binary(answer.data) }],
  FSPage: (entries, answer) => [entries, answer.entries],
  FSStat: (entry, answer) => [entry, answer.entry],
  FSExists: (exists, answer) => [exists, answer.exists],
  FSChange: nothing => [nothing, undefined],
  FSEditResult: (digest, answer) => [digest, answer.sha256],
};

interface Differs {
  /** What the SDK sends in its own way. Undefined is not sent. */
  query?: object;
  body?: object;
  /** The answers to what the method sends before and after the request of the example. */
  before?: unknown[];
  after?: unknown[];
  /** What the method returns when it needed more than this answer. */
  returns?: unknown;
  /** What the method throws once it has the answer. */
  throws?: object;
  /** The method refuses this and sends nothing. */
  refuses?: object;
}

const page = { query: { limit: "200" } }, folder = { body: { limit: 200 } };
const own = { body: { source_run: "run_example" } };
/** A change returns at once with `wait: false`. Otherwise the SDK waits by reading the run. */
const unheld = { wait_seconds: undefined };

const DIFFERS: Record<string, Differs> = {
  "list: the first page": { ...page, after: [{ sandboxes: [], next_cursor: null }] },
  "list: the last page": { ...page, before: [{ sandboxes: [], next_cursor: "MTc5NzkzMzYwMDAwMDAwMC5zYl9leGFtcGxl" }] },
  "list: one without a run yet and one of a size that is no longer sold": page,
  "status: waiting for room": { query: unheld },
  "create: every choice": { body: unheld },
  "stop: stopped": { body: unheld },
  "resume: running again": { body: unheld },
  "fork: nothing chosen": own,
  "fork: the original's labels, changed": own,
  "snapshot: the current save": own,
  // The idempotency key names the job.
  "exec: still running": { body: { job: undefined } },
  "exec: a time limit for the command": { body: { job: undefined } },
  "exec: open input after its first bytes": { refuses: { name: "TypeError", message: /^Set either stdin/ } },
  "jobs: the first page": { ...page, after: [{ sandbox: "sb_example", jobs: [], next_cursor: null }] },
  "jobs: the last page, with output that is no longer kept": { ...page, before: [{ sandbox: "sb_example", jobs: [], next_cursor: "c2JfZXhhbXBsZS5qb2JfZXhhbXBsZQ" }] },
  "jobs: a sandbox that got no command": page,
  "preview: for the project": { body: { visibility: "private" } },
  "input: less taken than sent": { body: { end: false }, after: [{ sandbox: "sb_example", job: "job_example", offset: 6, closed: false }], returns: { offset: 6, closed: false } },
  "input: only the end": { body: { data: "" }, before: [{ sandbox: "sb_example", job: "job_example", offset: 6, closed: false }] },
  "input: a command that has ended, so the offset is only repeated": { body: { end: false }, throws: { code: "stdin_closed", job: "job_example" } },
  "fs_list: a full page of a folder": { ...folder, after: [{ sandbox: "sb_example", entries: [] }] },
  "fs_list: the last page of a folder": { ...folder, before: [{ sandbox: "sb_example", entries: [], next: "YXBwLnB5" }] },
  "fs_list: an empty folder": folder,
  "fs_search: an empty page that is not the last": { after: [{ sandbox: "sb_example", entries: [] }] },
};

/** The answer as a newer Heaven can give it, with something new in every object. */
function newer(value: any): any {
  if (Array.isArray(value)) return value.map(newer);
  if (value === null || typeof value !== "object") return value;
  return { ...Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, newer(inner)])), from_the_future: "kept" };
}

const sent = (fields: object) => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
const named = (operation: string, name: string) => examples.cases.find(c => c.operation === operation && c.name === name)!.answer;
const wire = (r: Seen) => [r.method, r.url.href, r.body.toString("base64"), r.headers.get("idempotency-key")];

test("every operation has a method, or is known to have none", () => {
  assert.deepEqual([...Object.keys(CALLS), ...UNUSED].sort(), examples.operations.map(o => o.operation).sort());
  const names = new Set(examples.cases.map(c => `${c.operation}: ${c.name}`));
  assert.deepEqual(Object.keys(DIFFERS).filter(name => !names.has(name)), []);
  // The builders are no part of the package.
  assert.deepEqual(Object.keys(contract).filter(name => name in sdk), []);
});

for (const example of examples.cases) {
  const { operation, name, ids, fields, request, status, answer, answer_bytes } = example;
  const call = CALLS[operation];
  if (!call) continue; // The test above says so.
  test(`${operation}, ${name}: the method sends it, sends it again after a lost answer and returns what it says`, async (t) => {
    clock(t);
    const { query, body, before = [], after = [], returns, throws, refuses } = DIFFERS[`${operation}: ${name}`] ?? {};
    const reply: Reply = answer_bytes === undefined ? { status, json: newer(answer) } : { status, bytes: binary(answer_bytes) };
    const replies: Reply[] = [...before.map(json => ({ json })), "drop", reply, ...after.map(json => ({ json }))];
    let handle: object | undefined;
    let first = 0;
    const { heaven, seen } = serve((_, n) => {
      if (handle) return { json: handle };
      const next = replies[n - 1 - first];
      assert(next, "the method sent more than it should");
      return next;
    });
    const read = async <T>(json: object, get: () => Promise<T>) => {
      handle = json;
      const item = await get();
      handle = undefined;
      first = seen.length;
      return item;
    };
    const api = heaven.sandboxes;
    const key = { idempotencyKey: fields.job ?? "key_example" };
    const result = call({
      api, ids, key,
      box: () => read(named("run", "a run that ended"), () => api.getRun("run_example")),
      job: () => read(named("exec", "still running"), () => api.job({ sandbox: "sb_example", job: "job_example" })),
    }, fields, example);

    if (refuses) {
      await assert.rejects(result, refuses);
      assert.equal(seen.length, first);
      return;
    }
    const { answer: kind, idempotency } = examples.operations.find(o => o.operation === operation)!;
    if (throws) {
      await assert.rejects(result, throws);
    } else if (answer_bytes !== undefined) {
      assert.deepEqual(await result, binary(answer_bytes));
    } else {
      const [returned, expected] = RESULTS[kind]?.(await result, newer(answer)) ?? [await result, newer(answer)];
      assert.deepEqual(returned, returns ?? expected);
    }

    assert.equal(seen.length, first + replies.length);
    const [lost, repeated] = seen.slice(first + before.length);
    assert.deepEqual(wire(repeated!), wire(lost!));
    assert.deepEqual([lost!.method, lost!.url.pathname], [request.method, request.path]);
    assert.deepEqual(Object.fromEntries(lost!.url.searchParams), sent({ ...request.query, ...query }));
    if (request.content === undefined) assert.deepEqual(lost!.json, request.body && sent({ ...request.body, ...body }));
    else assert.equal(lost!.body.toString("base64"), request.content);
    if (request.method === "GET") assert.equal(lost!.headers.get("idempotency-key"), null);
    else if (idempotency === "key") assert.equal(lost!.headers.get("idempotency-key"), key.idempotencyKey);
    else assert(lost!.headers.get("idempotency-key"));
  });
}

test("a refusal keeps its code, its details and whether to send it again, also one from a newer Heaven", async (t) => {
  clock(t);
  for (const { name, status, answer, known, again } of examples.refusals) {
    const { heaven, seen } = serve(() => ({ status, json: { error: { ...answer.error, from_the_future: 7 } } }), { maxRetries: 1 });
    const { missing_micros, retry_after_seconds, idempotency_key, outcome_unknown, ...details } = answer.error;
    await assert.rejects(heaven.sandboxes.deleteSnapshot("base", { idempotencyKey: "mine" }), {
      name: "HeavenError", ...details, status, attempts: again ? 2 : 1, idempotencyKey: "mine",
      missingMicros: missing_micros, retryAfterSeconds: retry_after_seconds, outcomeUnknown: outcome_unknown || status >= 500 || undefined, details: { from_the_future: 7 },
    }, name);
    assert.equal(seen.length, again ? 2 : 1, name);
    assert.equal(details.code in contract.PROBLEM_CODES, known, name);
  }
});

// The first answers of the v2 API had no times of a command, and none of a
// restart inside the sandbox. Only the calls for files and open input, which
// came later, insist on what they asked for.
test("an answer of an older Heaven, without the fields that came later, is read as before", async () => {
  const box = {
    sandbox: "s", name: "web", state: "running", reason: null, run: "r", size: "small", nested: false, template: null, template_digest: null,
    labels: { team: "web" }, protected: false, created_at: "2026-12-21T20:15:38Z", queued_at: null, queue_expires_at: null, started_at: "2026-12-21T20:15:39Z",
    stopped_at: null, stop_at: null, idle_timeout_seconds: null, idle_pause_at: null, cost: null,
  };
  const ended = {
    sandbox: "s", job: "j", state: "finished", reason: null, exit_code: 0, stdout: "Linux\n", stderr: "", encoding: "utf-8", truncated: false,
    stdout_bytes: 6, stderr_bytes: 0, next: "6",
  };
  const replies: object[] = [box, { sandboxes: [box, { sandbox: "a", state: "paused" }] }, ended, ended, ended, { sandbox: "s", state: "stopping" }];
  const { heaven: { sandboxes: api }, seen } = serve((_, n) => ({ json: replies[n - 1] }));
  const got = await api.get("s");
  assert.deepEqual([got.id, got.run, got.labels, got.reason, got.restartedAt, got.status], ["s", "r", { team: "web" }, undefined, undefined, box]);
  // Without a cursor there are no more pages.
  assert.deepEqual((await api.list()).map(({ id, state }) => [id, state]), [["s", "running"], ["a", "paused"]]);
  assert.equal(seen.length, 2);
  for (const job of [await got.exec("uname"), await got.result("j"), await api.job({ sandbox: "s", job: "j" })]) {
    assert.deepEqual([job.id, job.sandboxId, job.state, job.exitCode, job.stdout, job.truncated, job.next], ["j", "s", "finished", 0, "Linux\n", false, "6"]);
  }
  const stopping = await got.stop({ wait: false });
  assert.deepEqual([stopping.state, stopping.run], ["stopping", undefined]);
  assert.equal(seen.length, replies.length);
});

test("an answer that is not one is never taken for a refusal or a result", async () => {
  const answers: [number, unknown][] = [
    [409, { error: { code: 7, message: "x" } }], [409, { error: { code: "changed" } }], [409, { error: null }], [409, { code: "changed", message: "x" }],
    [409, null], [409, []], [200, null], [200, 7], [200, "changed"], [500, { error: "changed" }],
  ];
  for (const [status, json] of answers) {
    const { heaven } = serve(() => ({ status, json }), { maxRetries: 0 });
    await assert.rejects(heaven.sandboxes.wallet(), { code: "no_answer", status }, JSON.stringify([status, json]));
  }
});
