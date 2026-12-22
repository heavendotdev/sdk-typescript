# Heaven TypeScript SDK

Fast, reliable, and cheap sandboxes for coding agents.

Run code in a Linux VM from TypeScript. Commands keep running when you
disconnect, and you can [save the sandbox](https://heaven.dev/docs/saves) for later.

[Quickstart](https://heaven.dev/docs/getting-started) | [TypeScript guide](https://heaven.dev/docs/sdks#typescript) | [Prices](https://heaven.dev/docs/spending#prices)

## Installation

```sh
npm install @heavendotdev/sdk@sandboxes
```

Use an ES module on Node.js 20.3 or newer, Deno or Bun. The SDK has no
runtime dependencies.

Version 0.12 uses a new API with new names. [Upgrade from 0.11](#upgrade-from-011)
lists them. Earlier versions keep working.

This release supports project sandboxes only. For legacy Computers and
pools, keep [version 0.8.0](https://github.com/heavendotdev/sdk-typescript/tree/v0.8.0)
and use `HEAVEN_DOMAIN=pools.heaven.dev` with a Computer key.
See [Moving from Heaven Computers](https://heaven.dev/docs/pools).

## Run a command

On your own computer, [install the CLI](https://heaven.dev/docs/cli#install)
and run `hvn auth login` once. The SDK uses the project you selected.
After `hvn project use`, restart your program.

For apps, CI and other runtimes, set `HEAVEN_API_KEY` to a [project key](https://heaven.dev/docs/keys#permissions)
with `create`, `status`, `exec`, `result` and `delete`. Live output also needs
`logs`, and copying files needs `files`. A key takes precedence over your CLI
sign-in. For another deployment, also set `HEAVEN_DOMAIN`.

```ts
import { Heaven } from "@heavendotdev/sdk";

const api = new Heaven().sandboxes;
await api.withSandbox({}, async (box) => {
  const job = await box.exec("uname -s");
  if (job.exitCode !== 0) throw new Error(job.stderr);
  console.log(job.stdout.trimEnd());
});
```

`withSandbox` always deletes its sandbox, also when the sandbox does not
start in time or your callback throws.

## Copy files, run and stream

```ts
const box = await api.create();
await box.upload("./app", "/work/app");
const job = await box.exec("npm ci && npm test", {
  cwd: "/work/app",
  env: { CI: "1" },
  onStdout: (text) => process.stdout.write(text),
  onStderr: (text) => process.stderr.write(text),
});
await box.download("/work/app/coverage", "./coverage");
await box.delete();
```

**Commands** run in bash as root. `exec` waits until the command ends, however
long it takes. A command that exits with an error is a normal result, so check
`exitCode`. When the exit code does not say why a command ended,
`job.reason.code` does, such as `out_of_memory`. `stdin` gives the command up
to 1 MiB of input. A lost connection neither stops a command nor runs it twice.

**To end a command**, start it with `wait: false` and call `await job.cancel()`.
What is left after 10 seconds is killed, or at once with `{ force: true }`.
`timeoutMs` and an `AbortSignal` end only the wait. The command keeps running.

**Copies** take a file or a whole folder of any size, with its links and
permissions. Files of the same name are replaced and others stay. Nothing
changes until all of it has arrived, and a download never writes outside the
folder you name. The result lists what was `skipped` or `changed` meanwhile.
Copies need Node.js, Deno or Bun.

## Keep a sandbox

`create` waits up to 5 minutes for the sandbox to run. If it does not start
in time, `create` deletes it and throws, so nothing can start later and
cost money unnoticed. Set `timeoutMs` to wait for longer.

```ts
const box = await api.create({ name: "web", labels: { team: "web" } });
const paused = await box.pause(); // Keeps memory, programs and files.
const resumed = await paused.resume();
const stopped = await resumed.stop(); // Keeps the files.
const copy = await stopped.fork({ name: "web-copy" });
await Promise.all([stopped.delete(), copy.delete()]);
```

`box.state` is `queued`, `starting`, `running`, `pausing`, `stopping`,
`deleting`, `paused`, `stopped`, `deleted` or `failed`. When it is not what
you asked for, `box.reason` has a `code` and a sentence. `box.status` is the
whole answer of the API, including the price and the times. Storage is free.

A nested sandbox can only stop, because its memory cannot be saved.

A sandbox runs until you stop or pause it. You can have it pause when nothing
uses it, or set an end time. Both can change at any time:

```ts
await box.update({ idleTimeoutSeconds: 3600 }); // Pause it after an hour without use. 0 is never.
await box.update({ stopAfterSeconds: 7200 }); // Stop it 2 hours after it started. 0 is never.
```

A paused sandbox can also start from its files alone. Its programs are lost:
`await paused.start({ discardMemory: true })`.

## Go on after a restart

Pass `wait: false` to get the sandbox or command as soon as Heaven has
accepted it. Save its ID, and read it again later:

```ts
const box = await api.create({ wait: false });
const running = await (await api.getRun(box.run!)).wait();

const job = await running.exec("npm test", { wait: false });
const result = await running.result(job.id);
for await (const chunk of result.stream()) process.stdout.write(chunk.stdout);
```

After a lost connection `stream` goes on where it was. In another process, pass
it the `next` of the last chunk you had.

With `wait: false` it is up to you to delete the sandbox.

Find sandboxes with `api.get("web")` or `api.list({ state: "running", labels: { team: "web" } })`.

## Errors and retries

When Heaven is busy or restarting, or when the connection is lost, the SDK
sends the request again up to three times. It waits a little longer each
time, and at least as long as Heaven asks for. Every change carries an
idempotency key, so it is never done twice. Set `maxRetries` to change the
number.

A `HeavenError` has a `code` to branch on and a `message` to show.

| Code | What it means |
| --- | --- |
| `insufficient_credit` | The workspace needs more credit. `missingMicros` says how much, in millionths of a US dollar. |
| `permission_missing` | The key lacks `permission`. |
| `wrong_state` | The sandbox is in `state`, which rules this out. |
| `memory_saved` | The sandbox is paused with its programs. Resume it, or start it with `discardMemory`. |
| `file_refused` | The file or folder could not be copied. The message says which and why. |
| `no_answer` | No usable answer came back. A change may have been made. Send it again with the same `idempotencyKey` to find out. |
| `sandbox_failed` | The sandbox ended in another state than you asked for. `handle` is the sandbox. |
| `job_failed` | The command has no exit code, for example because the sandbox stopped. |
| `cleanup_failed` | A new sandbox did not start and could not be deleted. Delete it yourself. |

See [all codes](https://heaven.dev/docs/reference/retries). A wait that takes
too long throws `SandboxTimeout`, and `await err.handle.wait()` goes on waiting.
`err.handle.reason` says what a start waits for, such as `waiting_for_capacity`.

## More

- `box.readText`, `box.readFile` and `box.writeFile` carry up to 1 MiB, in any runtime.
- `box.snapshot("base")` names the disk of a stopped or paused sandbox,
  including any credentials on it. `api.create({ snapshot: "base" })` starts from it.
- `api.runBatch(commands, { maxConcurrency: 4 })` runs
  [each command in its own sandbox](https://heaven.dev/docs/sdks#batch).
- `box.preview(3000)` gets a private web address for a port. `url` is for a
  browser. A program calls `fetch(preview.origin, { headers: heaven.previewHeaders() })`,
  where `heaven` is the client and its key has the `preview` permission.
  A redirect to another site is not followed, so the key stays with Heaven. Its
  address is in the header `Heaven-Location`.
- `create`, `start`, `resume` and `fork` also take `stopAfterSeconds` and
  [`idleTimeoutSeconds`](https://heaven.dev/docs/sandboxes#idle).
- `outbound: "off"` or `outbound: "domains:github.com"` limits
  [what the sandbox can reach](https://heaven.dev/docs/sandboxes#outbound).
- `budgetMicros` caps [what one sandbox may cost](https://heaven.dev/docs/spending#sandbox-cap).

## Upgrade from 0.11

| 0.11 | 0.12 |
| --- | --- |
| `seconds` | `stopAfterSeconds` |
| `idleSeconds`, `onIdle` | `idleTimeoutSeconds` |
| `requestId`, `newRequestId()` | `idempotencyKey`, `newIdempotencyKey()` |
| `connect(id)`, `ticket(ticket)` | `get(id)`, `getRun(run)` |
| `suspend()`, `destroy()` | `pause()`, `delete()` |
| `box.status.phase`, `outcome`, `persistence`, `pending` | `box.state` |
| `box.ticket` | `box.run` |
| `waitDurable()`, `checkpoint` | `box.status.protected` |
| `job.job`, `job.text`, `job.output` | `job.id`, `job.stdout` and `job.stderr`, `job.stdoutRaw` and `job.stderrRaw` |
| `job.pending` | `job.state === "running"` |
| `logs(job, offset)`, `stream(offset)` | `logs(job, after)`, `stream(after)`, with the `next` of an earlier read |
| `err.kind`, `retryAfter`, `operationId` | `err.code`, `retryAfterSeconds`, `run` or `job` |
| `retries` | `maxRetries` |
| `preview(port, { expiresIn })` | `preview(port, { expiresInSeconds })` |
| `wallet().available` and other amounts | `wallet().available_micros` |
| `quote()`, `extend()` | Removed. Storage is free and never expires. |

Times are RFC 3339 text. `create` deletes a sandbox that does not start in
time, and `exec` waits until the command ends.
