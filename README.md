# Heaven TypeScript SDK

Fast, reliable, and cheap sandboxes for coding agents.

Run tests in a Linux VM from TypeScript. Disconnect while a job runs,
retrieve its output by ID and [save the sandbox](https://heaven.dev/docs/saves) for later.

[Quickstart](https://heaven.dev/docs/getting-started) | [TypeScript guide](https://heaven.dev/docs/sdks#typescript) | [Prices](https://heaven.dev/docs/spending#prices)

## Installation

For project sandboxes, run `npm install @heavendotdev/sdk@sandboxes`.
Use an ES module on Node.js 20.3 or newer, Deno or Bun. The SDK has no
runtime dependencies.

This release supports project sandboxes only. For legacy Computers and
pools, keep [version 0.8.0](https://github.com/heavendotdev/sdk-typescript/tree/v0.8.0)
and use `HEAVEN_DOMAIN=pools.heaven.dev` with a Computer key.
See [Moving from Heaven Computers](https://heaven.dev/docs/pools).

## Project sandboxes

New projects draw from [prepaid workspace credit](https://heaven.dev/docs/spending).
In project and wallet responses, `cap` is `null` when no spending cap is set.
A cap of zero blocks new paid work.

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

While the SDK waits, the server can hold a ticket read or delete for
up to 20 seconds and reply as soon as the operation finishes. The SDK
polls on older servers. Reconnecting and using `wait: false` still return
immediately.

Cancel queued work with `await box.cancel()`. IDs, names, tickets and job
IDs are 1 to 64 ASCII letters, digits, dashes or underscores. Any other
value is refused before a request is sent.

Check the current project and allowed actions with `await api.project()`. After a stop or pause, use `await box.snapshot("base")` to save the disk, including any credentials. If the save is local, Heaven uploads it first.

Creating a snapshot requires `fork` permission. When `checkpoint` is `durable`, the save is in the archive and `await box.storage()` returns the storage record. Storage is free for paused sandboxes, stopped sandboxes and named snapshots. None of them expire. We’ll email you at least 30 days before introducing storage charges or retention limits.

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
On enabled nodes, use `{ outbound: "domains:github.com,registry.npmjs.org" }`
to limit HTTP and HTTPS to those hosts. This grants no integration access.
The setting survives a restart or resume. See [outbound access](https://heaven.dev/docs/sandboxes#outbound).

### Follow sandbox output

Start a detached command with the logs permission, then read combined output as bytes. To reconnect, pass the byte count already received to `stream`.

```typescript
for await (const chunk of job.stream()) process.stdout.write(chunk);
```

Use `sandboxes.runBatch` to [run commands in temporary sandboxes](https://heaven.dev/docs/sdks#batch) with a concurrency limit and automatic cleanup.

To [reuse installed dependencies](https://heaven.dev/docs/sdks#prepare), remove saved credentials, stop the sandbox and call `await box.snapshot("base")` on the stopped sandbox.

To [pause after five quiet minutes](https://heaven.dev/docs/sandboxes#idle), pass `idleSeconds: 300, onIdle: "memory"` at creation. Use the files mode with nested VMs.

Use `budgetMicros` at creation to [cap lifetime sandbox compute](https://heaven.dev/docs/spending#sandbox-cap) in US microdollars. Each run must fit the remaining amount.

Pass `outbound: "integrations"` to [restrict a sandbox to the managed gateway](https://heaven.dev/docs/sandboxes#outbound). The sandbox still needs a separate grant for each service.
