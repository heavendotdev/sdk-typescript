# Heaven TypeScript SDK

Fast, reliable, and cheap sandboxes for coding agents.

Run tests in a Linux VM from TypeScript. Disconnect while a job runs,
retrieve its output by ID and [save the sandbox](https://heaven.dev/docs/saves) for later.

[Quickstart](https://heaven.dev/docs/getting-started) | [TypeScript guide](https://heaven.dev/docs/sdks#typescript) | [Prices](https://heaven.dev/docs/spending#prices)

## Installation

Run `npm install @heavendotdev/sdk`. Use an ES module on Node.js 20.3 or newer,
Deno or Bun. The SDK has no runtime dependencies.

## Project sandboxes

For local development in Node.js, [install the CLI](https://heaven.dev/docs/cli#install)
and run `hvn auth login` once. The SDK uses your selected project.
After `hvn project use`, restart your program.

For apps, CI and other runtimes, set `HEAVEN_API_KEY` to a [project key](https://heaven.dev/docs/keys#permissions)
with `create`, `status`, `exec`, `result` and `destroy`. A key takes precedence
over your CLI sign-in. For another deployment, also set `HEAVEN_DOMAIN` to
its API hostname.

This [example](https://github.com/heavendotdev/sdk-typescript/blob/main/examples/usage.ts)
creates a sandbox with a 60-second running limit. It starts `uname -s`,
looks up the result by job ID, prints `Linux` and requests deletion on exit.

```ts
import { Heaven } from "@heavendotdev/sdk";

const api = new Heaven().sandboxes;
await api.withSandbox({ seconds: 60 }, async (box) => {
  const job = await box.exec("uname -s", { wait: false });
  const result = await (await box.result(job.job)).wait();
  if (result.exitCode !== 0) throw new Error(result.text);
  console.log(result.text.trimEnd());
});
```

Await a single operation or use `Promise.all` for concurrency. For detached work save the ticket from `await api.create({ wait: false })` and reconnect with `await api.ticket(ticket)`. Use `timeoutMs` or an `AbortSignal` to stop waiting. A `SandboxTimeout` exposes the last snapshot as `handle`, and `await err.handle.wait()` waits again on the same ticket.

### Fork a stopped sandbox

Use `const child = await stopped.fork()` on the handle returned by stop. The new sandbox
has its own disk, identity and bill. The parent stays stopped. The disk
copy includes saved credentials. Grant `fork` and `create`, plus `status`
to wait for the child.

### Stop, suspend, start and resume

`stop` keeps the sandbox's files and works on every size. `suspend` also
keeps its memory on any non-nested size.

```ts
const box = await api.create({ seconds: 600 });
const stopped = await box.stop(); // persistence "files"
const started = await stopped.start({ seconds: 600 });

const saver = await api.create({ size: "small", seconds: 600 });
const paused = await saver.suspend(); // persistence "memory"
const resumed = await paused.resume({ size: "small", seconds: 600 });

await Promise.all([started.delete(), resumed.delete()]);
```

Start and resume keep the original size, nesting mode and template version.
For a prepared template, take `size`, `nested`, the template ID and its digest
from the same project offer in `hvn sandbox templates --json`.

```typescript
await api.create({ size, nested, template: id, templateDigest: digest })
```

A finished stop or suspend has phase `closed`, outcome `suspended` and
`status.persistence` set to `files` or `memory`. A stop that kept no files,
or a suspend that kept no memory, fails its wait with `SandboxFailed`.
Its `operationId` is the ticket and its `handle` the final snapshot. The
SDK never retries with another kind of save. `start` and `resume` take an
optional `size` and `seconds` and wait for `running`. `delete` waits for
`closed` with outcome `destroyed`, and `destroy` does the same. Each takes
`wait: false`, `timeoutMs`, `signal` and `requestId`. `connect` by ID or
name can show a stopped or suspended sandbox with phase `suspended` and
its `persistence`.

Cancel queued work with `await box.cancel()`. IDs, names, tickets and job
IDs are 1 to 64 ASCII letters, digits, dashes or underscores. Any other
value is refused before a request is sent.

Check the current project and allowed actions with `await api.project()`. For a suspended sandbox, `await box.storage()` returns the storage record. Storage is free for paused sandboxes, stopped sandboxes and named snapshots. None of them expire. We’ll email you at least 30 days before introducing storage charges or retention limits.

`storage.free_until` and `storage.expires_at` are both zero for a current save. Older receipts keep their original dates and show the settled charge in US microdollars in `storage.charged`.

### Resume an interrupted wait

When a status read fails after acceptance, `HeavenError.operationId` holds the
lifecycle ticket or command job ID. Reconnect with `await (await api.ticket(ticket)).wait()`
for a lifecycle change or `await (await box.result(job)).wait()` for a job.
After reconnecting to a start ticket, check that `box.status.phase` is
`running`. A cancelled start also ends the wait.

If you lost the first response before getting a ticket or job ID, retry
only with the original request ID and identical fields. A new ID can
start new work.

A timeout only stops the local wait. If creation times out before the
cleanup block starts, reconnect by ticket. You can cancel queued work
with `cancel` or delete the sandbox if it started. Once entered, the
block deletes its sandbox on exit even if a command times out. To keep work across disconnects, create the sandbox outside that
block and save its stable ID and ticket.

List entries expose the RFC 3339 creation time in `box.createdAt`, or
`undefined` when absent. The single-call file methods support up to 1 MiB. Read logs from
the next byte offset while pending. Web previews are private by default.
Only share an expiring link or make a preview public when intended.

Use `box.transfer` for [resumable transfers](https://heaven.dev/docs/files#resumable) under `/work`.
Keep the ticket returned by `start`. Send up to 512 KiB of bytes per chunk
and verify the whole file with a SHA-256 digest at `commit`.

### Limit outbound access

Use `{ outbound: "off" }` at creation to disable outbound access.
The setting survives a restart or resume. See [outbound access](https://heaven.dev/docs/sandboxes#outbound).

### Follow sandbox output

Start a detached command with the logs permission, then read combined output as bytes. To reconnect, pass the byte count already received to `stream`.

```typescript
for await (const chunk of job.stream()) process.stdout.write(chunk);
```

Use `sandboxes.runBatch` to [run commands in temporary sandboxes](https://heaven.dev/docs/sdks#batch) with a concurrency limit and automatic cleanup.

Use `waitForDurable: true` with `snapshot` on a stopped sandbox to [reuse installed dependencies](https://heaven.dev/docs/sdks#prepare) after the backup is verified. Remove saved credentials first.

To [pause after five quiet minutes](https://heaven.dev/docs/sandboxes#idle), pass `idleSeconds: 300, onIdle: "memory"` at creation. Use the files mode with nested VMs.

Use `budgetMicros` at creation to [cap lifetime sandbox compute](https://heaven.dev/docs/spending#sandbox-cap) in US microdollars. Each run must fit the remaining amount.

Pass `outbound: "integrations"` to [restrict a sandbox to the managed gateway](https://heaven.dev/docs/sandboxes#outbound). The sandbox still needs a separate grant for each service.

## Legacy Computers

[Export your work](https://pools.heaven.dev/docs/snapshots#export) before
Computers and pools close at the end of December 23, 2026 UTC.
See [Moving from Heaven Computers](https://heaven.dev/docs/pools).

For legacy requests only, set `HEAVEN_DOMAIN=pools.heaven.dev` and provide
your existing Computer API key through `HEAVEN_API_KEY` in the same process.
Keep these settings separate from sandbox clients. Never send a project
key to the legacy service.

```ts
import { Heaven, HeavenError } from "@heavendotdev/sdk";

const heaven = new Heaven();

const created = await heaven.computers.create({ name: "blog", pool: "web" });
if ("operation" in created) {
  const op = await heaven.operations.wait(created.operation.id);
  if (op.state === "complete") {
    const run = await heaven.exec("blog", "uname -a");
    console.log(run.exitCode, run.text());
  }
}

for await (const c of heaven.computers.each({ pool: "web", states: ["failed"] })) {
  console.log(c.name, c.state_message);
}

// Any other command, by its name and its fields (docs/COMMAND_REFERENCE.md).
const pools = await heaven.command("pool view", { pool: "web" });
```

| Method | Command | Route |
| --- | --- | --- |
| `computers.list(filter)`, `computers.each(filter)` | `view` | `GET /v1/computer/` |
| `computers.view(name)` | `view NAME` | `GET /v1/computer/?computer=NAME` |
| `computers.create(fields)` | `create` | `POST /v1/computer/create` |
| `computers.delete(names)` | `delete` | `POST /v1/computer/delete` |
| `computers.start`, `stop`, `restart` | `start`, `stop`, `restart` | `POST /v1/computer/modify` |
| `operations.view(id)`, `operations.wait(id)` | `operation view` | `GET /v1/operation/` |
| `exec(name, command, {stdin})` | `exec` | `POST /v1/computer/exec` |
| `execStream(name, command, {stdin, signal, timeoutMs})` | `exec` | `POST /v1/computer/exec`, `Accept: application/x-ndjson` |
| `files.upload(name, path, source, {mode})`, `files.uploadFile(name, localPath, path)` | `exec --upload` | `POST /v1/computer/exec?upload=PATH`, the file as the body |
| `files.download(name, path)`, `files.downloadFile(name, path, localPath)` | `exec --download` | `GET /v1/computer/exec?download=PATH` |
| `command(name, fields)` | any | the catalog's route for it |
| `request({method, path, query, body})` | any | the path given |

Answers are the commands' `data`, typed for the fields programs usually
read; [OpenAPI specification](https://pools.heaven.dev/docs/openapi.json) has every field, and
fields Heaven adds arrive untyped. `command` and `request` answer
`{data, status, requestId, exitStatus}`.

### Errors

Every refusal is a `HeavenError` carrying Heaven's error as it was sent:
`kind` (branch on it), `message` (show it; its wording changes),
`status`, `requestId`, `operationId`, `url` (the page that fixes it, such
as Stripe's for `payment_required`), `action` (`{command, line}`, the
command the message suggests) and `retryAfter` (seconds, for
`rate_limited`, `busy` and an `over_capacity` for a server with no room).
[The kinds](https://pools.heaven.dev/docs/reference/errors)
are Heaven's, and two come from the client when no answer could be read:

- `unknown` for a change: it may have been done. Read its operation, or
  send it again with the same request ID.
- `unavailable` for a read: nothing changed; send it again.

### Retries

Each change that [takes a request
ID](https://pools.heaven.dev/docs/reference/retries) (`create`, `delete`, `start`, `stop`,
`restart`, and through `command` every one whose catalog entry has the
`request-id` flag, as the lobby decides) is sent with one as its
`Idempotency-Key`: yours (`{requestId}`) or one made before sending.
Sending the same change again with it answers the first answer and never
does it twice, so it is answered as `request_id` and on the error as
`requestId`:

```ts
try {
  await heaven.computers.restart("blog");
} catch (e) {
  if (e instanceof HeavenError && e.kind === "unknown" && e.requestId) {
    await heaven.computers.restart("blog", { requestId: e.requestId }); // the first restart's answer
  } else throw e;
}
```

The client itself sends a request again only when its connection failed
before any answer (once, a second later, `retries` to change it), and only
a read or a change with a request ID. It never sends again after a
timeout, a refusal, or for a change without a request ID. `command`
refuses a `requestId` for a command that takes none, before sending.

`exec` is never sent again: an answer lost on the way is `unknown`, and
only the Computer can say whether the command ran. It answers within 30
seconds and 1 MiB of output. `execStream` runs one for up to an hour with
its output as it is written; a job that must outlast the connection starts
itself in the background (`nohup CMD >LOG 2>&1 &`) and is checked with
another `exec`.

### Streamed exec

```ts
const run = await heaven.execStream("blog", "make test");
for await (const { stream, data } of run) process[stream].write(data); // stream is "stdout" or "stderr"
console.log("exit", run.exitCode); // or: await run.copyTo(process.stdout, process.stderr)
```

- `data` is the bytes as written, not whole lines. A non-zero exit is
  `exitCode`, not an error.
- A refusal before the command starts (a missing or paused Computer, a key
  without `exec`, a busy host) rejects `execStream` itself with the usual
  `HeavenError`.
- Once output has begun, a stream that ends without an exit status fails
  the loop with an `ExecStreamError` (`unknown`). `fromHeaven` is true for
  the lobby's own error line, whose message says what happened, and false
  for a connection cut, a line that can't be read, or the timeout. The
  command may have run: check inside the Computer before running it again.
- It is sent once and never again, and output already given is not given
  again.
- Leaving the loop early (`break`), `run.cancel()` or the call's `signal`
  ends the request, which stops the command. The signal's reason is what
  the loop throws.
- `timeoutMs` bounds the whole stream (61 minutes: the lobby stops a
  streamed command after an hour, and the minute more lets its last line
  arrive), apart from the client's `timeoutMs` for other requests.

### Files

```ts
await heaven.files.uploadFile("blog", "site.tar", "/srv/site.tar", { mode: 0o644 });
await heaven.files.upload("blog", "/etc/app.conf", "port = 8080\n");
await heaven.files.downloadFile("blog", "/var/log/app.log", "app.log");
const log = await heaven.files.download("blog", "/var/log/app.log"); // a ReadableStream of its bytes
```

Files move as `scp` moves them, as the user a command runs as, and need
what `exec` needs: the `exec` command and a running Computer. They stream,
so a file of any size takes the same memory, and a transfer takes as long
as it keeps moving: the client's `timeoutMs` bounds a wait with no
progress, not the whole transfer. `uploadFile` and `downloadFile` need
Node; the rest uses only `fetch` and web streams.

- **Upload.** The source is bytes, text (sent as UTF-8), a `Blob`, or a
  `ReadableStream` or async iterable of bytes read to its end. Heaven
  writes beside the old file and renames over it once the bytes are
  whole, so a refused or broken upload leaves the old file as it was.
  `mode` (`0o644` or `"0644"`) sets the permissions; without it a file
  already there keeps its own.
- **Sending an upload again** is harmless, so one whose connection failed
  is sent again, a second apart, when its source can be read again
  (bytes, text, a `Blob` or a local file). A stream is read once. Its
  answer lost after it was sent whole is `unknown` (read the file to see
  whether it changed); broken before then, it is `unavailable`, and the
  file is unchanged.
- **Download.** A missing or unreadable file is refused (`not_found`,
  `denied`) before any byte. `download` answers a stream of the bytes as
  they arrive; one cut short fails with a `DownloadCutError`
  (`unavailable`, with `bytes`, how many arrived) after those bytes,
  never ends as if whole, so a reader that keeps what it read discards
  it then. `downloadFile` writes beside the local file and renames over
  it once whole, keeping a replaced file's permissions, so a refusal or a
  download cut short leaves a file already there as it was; one cut short
  starts over. `download` is sent again only while no byte has arrived.

### Where the key goes

The key is sent only to the configured origin: `baseUrl` is HTTPS, or HTTP
to a loopback address (`localhost`, `127.x.x.x`, `[::1]`) for a local
stand-in. A `request` path or a catalog route that would leave that origin
(an absolute URL, `//host`, `/\host`) is refused before anything is sent,
and redirects are not followed.

### Not in this version

- Disk export and live reads (`/v1/events`): use `request` or the
  `heaven` program.
- Resumable exec.
- Typed methods beyond Computers, operations and exec; `command` reaches
  the rest.

## Develop

```sh
npm install
npm run check   # typecheck, tests, build, and the example against the stand-in (Node 22.18 or newer)
```

The tests (`test/`) run the client against a loopback server answering
what the lobby answered for the docs (`web/apps/docs/generated/responses.json`)
on the routes the catalog derives (`reference.json`), with a dummy key. A
test also checks that each typed method's route is the catalog's.
