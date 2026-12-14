# Heaven TypeScript SDK

[Heaven](https://heaven.dev) gives every agent a computer: a persistent Linux
Computer with root access, in pools that share CPU, memory and storage. Start
with [getting started](https://heaven.dev/docs/getting-started) and the
[SDK guide](https://heaven.dev/docs/sdks#typescript); [pricing](https://heaven.dev/pricing)
has the prices.

A small client for Heaven's `/v1` HTTPS API ([HTTP API guide](https://heaven.dev/docs/http-api)):
list, read, create, delete, start, stop and restart Computers, follow
operations, run a bounded command in a Computer, and move files in and out
of one. Any other command runs
by its catalog name through `command`. It has no runtime dependencies and
uses the runtime's `fetch` (Node 20.3 or newer, Deno, Bun).

Install it with `npm install @heavendotdev/sdk`.

## Project sandboxes

Set a spending cap and fund your project in the dashboard. Create a project
key with `create`, `status`, `exec`, `result` and `destroy` for this example.
Set `HEAVEN_DOMAIN` to the **API host** in your project's **Settings**
(hostname only) and `HEAVEN_API_KEY` to the project key. The example creates
a temporary sandbox, runs a command and destroys the sandbox when the block exits.

```ts
import { Heaven } from "@heavendotdev/sdk";

const api = new Heaven().sandboxes;
await api.withSandbox({ seconds: 60 }, async (box) => {
  const job = await box.exec("printf hello", { wait: false });
  const result = await box.result(job.job);
  console.log((await result.wait()).text);
});
```

Await a single operation or use `Promise.all` for concurrency. For detached work save the ticket from `await api.create({ wait: false })` and reconnect with `await api.ticket(ticket)`. Use `timeoutMs` or an `AbortSignal` to stop waiting. A `SandboxTimeout` exposes the last snapshot as `handle`.

Check the current project and allowed actions with `await api.project()`. For a suspended sandbox, `await box.storage()` shows expiration and charges. Review the maximum charge from `await box.quote(3600)` before applying its quote ID with `await box.extend(quoteId)`.

`storage.maximum` is the maximum charge in US microdollars. The first 24 hours are free. For paid storage, the quote gives the rate per GiB for 30 days in `storage.micros_per_gib_30_days` or per GiB for one second in `storage.micros_per_gib_second`. Only one rate is positive.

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
with the `cancel` scope or destroy the sandbox if it started. Once
entered, the block destroys its sandbox on exit even if a command times
out. To keep work across disconnects, create the sandbox outside that
block and save its stable ID and ticket.

List entries expose the RFC 3339 creation time in `box.createdAt`, or
`undefined` when absent. File transfers support up to 1 MiB. Read logs from
the next byte offset while pending. Web previews are private by default.
Only share an expiring link or make a preview public when intended.

## Computers

```ts
import { Heaven, HeavenError } from "@heavendotdev/sdk";

const heaven = new Heaven(); // HEAVEN_API_KEY, and HEAVEN_DOMAIN or heaven.dev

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

In a source checkout, `examples/usage.ts` creates a Computer, waits for it,
runs a command in it and deletes it:
`HEAVEN_API_KEY=… node examples/usage.ts my-scratch web`. `npm run example`
runs the same code against a loopback stand-in answering what the lobby
answered for the docs, without a key, spending nothing.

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
read; [OpenAPI specification](https://heaven.dev/docs/openapi.json) has every field, and
fields Heaven adds arrive untyped. `command` and `request` answer
`{data, status, requestId, exitStatus}`.

## Errors

Every refusal is a `HeavenError` carrying Heaven's error as it was sent:
`kind` (branch on it), `message` (show it; its wording changes),
`status`, `requestId`, `operationId`, `url` (the page that fixes it, such
as Stripe's for `payment_required`), `action` (`{command, line}`, the
command the message suggests) and `retryAfter` (seconds, for
`rate_limited`, `busy` and an `over_capacity` for a server with no room).
[The kinds](https://heaven.dev/docs/reference/errors)
are Heaven's, and two come from the client when no answer could be read:

- `unknown` for a change: it may have been done. Read its operation, or
  send it again with the same request ID.
- `unavailable` for a read: nothing changed; send it again.

## Retries

Each change that [takes a request
ID](https://heaven.dev/docs/reference/retries) (`create`, `delete`, `start`, `stop`,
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

## Streamed exec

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

## Files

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

## Where the key goes

The key is sent only to the configured origin: `baseUrl` is HTTPS, or HTTP
to a loopback address (`localhost`, `127.x.x.x`, `[::1]`) for a local
stand-in. A `request` path or a catalog route that would leave that origin
(an absolute URL, `//host`, `/\host`) is refused before anything is sent,
and redirects are not followed.

## Not in this version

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
