# Heaven TypeScript SDK

Fast, reliable, and cheap sandboxes for coding agents.

Run code in a Linux VM from TypeScript. Commands keep running when you
disconnect, and you can [save the sandbox](https://heaven.dev/docs/saves) for later.

[Quickstart](https://heaven.dev/docs/getting-started) | [TypeScript guide](https://heaven.dev/docs/sdks#typescript) | [Prices](https://heaven.dev/docs/spending#prices)

## Installation

```sh
npm install @heavendotdev/sdk
```

Use an ES module on Node.js 20.3 or newer, Deno or Bun. The SDK has no
runtime dependencies.

Version 0.12 uses a new API with new names. [Upgrade from 0.11](#upgrade-from-011)
lists them. Earlier versions keep working.

This release supports project sandboxes only. For legacy Computers and
pools, keep [version 0.8.0](https://github.com/heavendotdev/sdk-typescript/tree/v0.8.0)
(`npm install @heavendotdev/sdk@0.8.0`) and use `HEAVEN_DOMAIN=pools.heaven.dev` with a Computer key.
See [Moving from Heaven Computers](https://heaven.dev/docs/pools).

## Sign in

**On your own computer**, [install the CLI](https://heaven.dev/docs/cli#install)
and sign in once. `new Heaven()` then uses the project you selected. Restart
your program after you select another.

```sh
hvn auth login
hvn project use
```

**In apps, CI and other runtimes**, set `HEAVEN_API_KEY` to a [project key](https://heaven.dev/docs/keys#permissions).
It takes precedence over your CLI sign-in. For another deployment, also set
`HEAVEN_DOMAIN`.

| To | The key needs |
| --- | --- |
| Create, use and delete a sandbox | `create`, `status`, `exec`, `result` and `delete` |
| List commands, and read output while one runs | `logs` |
| Copy and change files | `files` |

A project key can spend your credit, so never send one to a browser. In a
page, call your own server.

## Run a command

```ts
import { Heaven } from "@heavendotdev/sdk";

const api = new Heaven().sandboxes;
const options = { stopAfterSeconds: 300 };
await api.withSandbox(options, async (box) => {
  const job = await box.exec("uname -s");
  if (job.exitCode !== 0) throw new Error(job.stderr);
  console.log(job.stdout.trimEnd());
});
```

`withSandbox` deletes its sandbox at the end, also when the sandbox does not
start in time or your callback throws. If the delete fails, it throws
`cleanup_failed`: `err.sandbox` is the ID to delete, and `err.suppressed` is
what your callback threw. A program that is killed, or exits in the callback,
deletes nothing. `stopAfterSeconds` limits what that costs: Heaven stops the
sandbox 5 minutes after it started, which ends the charge. Its files stay, for
free, until you delete it.

A sandbox from `create` is yours to delete:

```ts
const box = await api.create();
try {
  await box.exec("npm test");
} finally {
  await box.delete();
}
```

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
`job.reason.code` does, such as `out_of_memory`. `stdout` and `stderr` are
always apart. A lost connection neither stops a command nor runs it twice.

**Arguments that you did not write**, such as file names and messages, belong
in `execArgv`. The program gets each one as it is, whatever is in it:

```ts
await box.execArgv(["git", "commit", "-m", message], { cwd: "/work/app" });
```

**To end a command**, start it with `wait: false` and call `await job.cancel()`.
What is left after 10 seconds is killed, or at once with `{ force: true }`.

**To limit how long a command runs**, set `executionTimeoutSeconds`, from 1 to
86400. Heaven then ends it, also when your program is gone:

```ts
const job = await box.exec("npm test", { executionTimeoutSeconds: 600 });
if (job.reason?.code === "execution_timeout") console.error("The tests took more than 10 minutes.");
if (job.state !== "finished" || job.exitCode !== 0) throw new Error(job.stderr);
```

The job then has the `state` `cancelled`, its output and its real `exitCode`. That
can be 0, because a program can end well when it is told to. So check that `state`
is `finished` before you trust the code. Without an exit code, `exec` and `wait`
throw `job_failed` as always, and `err.handle` has the same `reason`.

**Copies** take a file or a whole folder of any size, with its links and
permissions. Files of the same name are replaced and others stay. Nothing
changes until all of it has arrived, and a download never writes outside the
folder you name. The result lists what was `skipped` or `changed` meanwhile.
Copies need Node.js, Deno or Bun.

## Send input while a command runs

`stdin` gives a command all of its input at once, up to 1 MiB. To send more,
or to answer a program while it runs, keep its input open:

```ts
const job = await box.execArgv(["sort", "-n"], { stdinOpen: true, stdinTimeoutSeconds: 60, wait: false });
for (const n of [30, 4, 100]) await job.writeStdin(`${n}\n`);
await job.closeStdin();
const { stdout } = await job.wait();
```

`writeStdin` takes text or bytes of any size and returns once the command has
all of them, so a slow reader slows you down instead of filling memory. Writes
at the same time go one after the other. If the command ends or closes its
input before it has everything, the write throws `stdin_closed`.

- `closeStdin` ends the input, and returns once it is closed. Many programs
  only then finish.
- `stdinStatus` says how many bytes the command has, as `offset`, and whether
  its input is `closed`. It also keeps `stdinTimeoutSeconds` from running out.
- When no write comes for `stdinTimeoutSeconds`, Heaven cancels the command.
  Its `state` is then `cancelled`, and it can still have an `exitCode`, such as
  143 or even 0. So check that `state` is `finished` before you trust the code.
- Let one program at a time write to a command.

**If a write throws**, also after an abort, the command can have part of the
data. Other writes and `closeStdin` are refused until you say how to go on,
because the command would take part of its input for all of it:

```ts
const { offset } = await job.stdinStatus();
await job.writeStdin(data.subarray(offset - start), { offset }); // `data` began at `start`.
```

Or write the same data again from where it began, with `{ offset: start }`. A
`HeavenError` has that as `err.offset`. What the command already has is skipped.

**In another program**, or after an `exec` that repeats your own
`idempotencyKey`, the command can already have input. The first write then
needs an `offset`: 0 to send the same input again from its start, or the one
from `stdinStatus` to go on after it. Without one it is refused, and nothing is
sent.

A sandbox that has been running since before this feature refuses the command
with `sandbox_outdated`, and the message says what to do. An older Heaven
refuses it with `invalid_request`, and `err.field` is `stdin_open`. Nothing runs
either way.

## Work with files

`box.fs` reads, writes and changes files without a command. A project key needs
the `files` permission:

```ts
await box.fs.write("/work/app/config.json", JSON.stringify(config)); // Text or bytes, of any size.
const bytes = await box.fs.read("/work/app/out.png");
const text = new TextDecoder().decode(await box.fs.read("/work/app/config.json"));

await box.fs.copyFromLocal("./app", "/work/app"); // The same as box.upload.
await box.fs.copyToLocal("/work/app/coverage", "./coverage"); // The same as box.download.
```

- `write` replaces a file that is there, once all of the new one has arrived.
  Only root can read the new file. Its folder must exist, and a folder is never
  replaced.
- Up to 1 MiB goes in one request, and more goes as a copy by itself. If a link has
  this name, a small file takes its place and a larger one is refused with
  `file_refused`. Remove the link first, or write to where it leads.
- A write that failed is never tried in the other way. With
  `err.outcomeUnknown` it may have been made. Up to 1 MiB, send it again with
  `err.idempotencyKey`. A larger one throws `outcome_unknown` and has no key, so
  look at the path before you write it again. With an `idempotencyKey`, it throws
  `invalid_request` and sends nothing, and so does `copyFromLocal`.
- `read` holds the whole file in memory. For a very large one use `copyToLocal`,
  which also says in `changed` if a program wrote to it meanwhile. A large file
  that says a wrong size, as some in `/proc` do, is refused with `file_refused`.
  Copy it with a command first.
- The copies, and files of more than 1 MiB, need Node.js, Deno or Bun. The rest
  works in any runtime.

To look at files and change them in place:

```ts
for (const { path, kind, size } of await box.fs.list("/work/app")) console.log(kind, size, path);
const found = await box.fs.search("/work/app", "src/"); // Everything below it with this in its path from there.

await box.fs.mkdir("/work/app/logs/old", { parents: true });
await box.fs.edit("/work/app/config.json", { oldText: '"debug": false', newText: '"debug": true' });
await box.fs.rename("/work/app/out.log", "/work/app/logs/old/out.log");
if (await box.fs.exists("/work/app/tmp")) await box.fs.remove("/work/app/tmp"); // A folder must be empty.
const { size } = await box.fs.stat("/work/app/config.json");
```

- A relative path starts in `/work`, also the new path of `rename`. The entries
  you get have absolute paths.
- `mkdir` and `rename` replace nothing. They throw `path_exists` if something
  is already there. With `parents`, a folder that is there is fine.
- `list` and `search` read every page. `iterate` and `iterateSearch` give the
  same entries one by one with `for await`, and stop asking when you stop.
- `search` looks for plain text, in upper and lower case as written. A folder
  that matches brings all that is in it.
- `edit` changes nothing unless the file holds `oldText` exactly once. With
  `expectedSha256` it also changes nothing if the file is not the one you read.
  It returns the digest of the new content for the next edit.
- An edit takes up to 1 MiB of old and new text together, in a file of up to
  1 MiB before and after. A new file takes the old one's place, so another
  hard link to it keeps the old content.
- `stat` and `read` throw `path_not_found` if nothing is there, and `exists`
  returns `false`. The code `not_found` is about the sandbox, or comes from a Heaven
  without these calls.

A sandbox that was started before Heaven had this feature answers
`sandbox_outdated`. Stop and start it. A pause does not help.

`box.readText`, `box.readFile` and `box.writeFile` carry one file of up to 1 MiB
in any runtime.

## Keep a sandbox

`create` waits up to 5 minutes for the sandbox to run. If it does not start
in time, `create` deletes it and throws, so nothing can start later and
cost money unnoticed. Set `timeoutMs` to wait for longer.

When Heaven has no room, a start waits for free, for up to 24 hours. Set
`queueTimeoutSeconds`, from 1 to 86400, on `create`, `start`, `resume` or
`fork` to give up sooner. A start that waited that long ends with the
reason `queue_expired`, costs nothing and throws `SandboxFailed`, and a
stopped or paused sandbox stays as it was. `SandboxTimeout` means instead
that your wait ended first.

```ts
const box = await api.create({ name: "web", labels: { team: "web" } });
const paused = await box.pause(); // Keeps memory, programs and files.
const resumed = await paused.resume();
const stopped = await resumed.stop(); // Keeps the files.
const copy = await stopped.fork({ name: "web-copy" });
await Promise.all([stopped.delete(), copy.delete()]);
```

A copy has the labels you give it, and none without them or with
`labels: {}`. `copyLabels: true` gives it the original's as Heaven accepts
the fork, and `labels` then changes them: a value sets one and `""` leaves
one out. A repeat with the same idempotency key gets the same copy and
labels, even after the original's changed. It needs the status permission.
The original's labels never change.

```ts
const review = await stopped.fork({ name: "web-review", copyLabels: true, labels: { stage: "review", run: "" } });
```

`box.state` is `queued`, `starting`, `running`, `pausing`, `stopping`,
`deleting`, `paused`, `stopped`, `deleted` or `failed`. When it is not what
you asked for, `box.reason` has a `code` and a sentence. `box.status` is the
whole answer of the API, including the price and the times. Storage is free.

A running sandbox can restart from the inside, after a `reboot` or a kernel
crash. Its programs end, and its files, its run and its charge go on.
`box.restartedAt` then says when, as an RFC 3339 time, and the reason is
`restarted_inside` while it runs. It is undefined when it has not
restarted, once a start or resume begins a new run, and from a Heaven that
does not report restarts. When the node it runs on stops answering, it
stays `running`, or `stopping` while a stop waits for the node, with the
reason `node_not_responding`: Heaven charges only the time the node
confirms. `not_responding` means instead that the sandbox itself hangs.
None of these reasons changes what the SDK does: a wait goes on until the
state it waits for, and nothing is sent again.

A nested sandbox can only stop, because its memory cannot be saved.

A sandbox runs until you stop or pause it. You can have it pause when nothing
uses it, or set an end time. Both can change at any time:

```ts
await box.update({ idleTimeoutSeconds: 3600 }); // Pause it after an hour without use. 0 is never.
await box.update({ stopAfterSeconds: 7200 }); // Stop it 2 hours after it started. 0 is never.
```

A paused sandbox can also start from its files alone. Its programs are lost:
`await paused.start({ discardMemory: true })`.

## Use the same sandbox again

`getOrCreate` finds the sandbox with a name, or creates it:

```ts
let { sandbox, created } = await api.getOrCreate("web", { size: "small" });
sandbox = await sandbox.wait(); // Another program can be starting or stopping it.
if (sandbox.state === "paused") sandbox = await sandbox.resume(); // Its programs go on.
if (sandbox.state === "stopped") sandbox = await sandbox.start(); // From its files.
```

One that is already there comes back as it is, and `created` is false. Nothing
starts it, changes it to fit the options or waits for it. When two programs ask
at once, one creates it and the other gets the same one. `create` alone throws
`name_taken` instead.

`getOrCreate` waits for a new sandbox to run, but unlike `create` it never
deletes one, because another program can already use it. If the wait ends early,
the sandbox can still run and cost money. `SandboxTimeout` and, after an abort,
`SandboxAborted` have it as `err.handle`, and other errors have its ID as
`err.sandbox`. If Heaven had not answered 10 seconds after the abort, there is no
`err.handle`, so look for the name.
[examples/shared.ts](examples/shared.ts) has a whole program.

Find sandboxes with `api.get("web")` or `api.list({ state: "running", labels: { team: "web" } })`.
`list` reads every page, and `for await (const box of api.iterate())` gives them
one by one.

## Go on in another program

A command does not need the program that started it. Save its reference, and
go on with it after a restart, on another computer or with another language's
SDK:

```ts
const job = await box.exec("npm test", { wait: false });
await writeFile("job.json", JSON.stringify(job.reference()));
```

```ts
const job = await api.job(JSON.parse(await readFile("job.json", "utf8")));
for await (const chunk of job.stream()) {
  if (chunk.truncated) console.error("Some output is missing here.");
  process.stdout.write(chunk.stdoutRaw);
  process.stderr.write(chunk.stderrRaw);
  await writeFile("job.json", JSON.stringify(job.reference(chunk.next)));
}
const { state, exitCode } = await job.wait();
```

The reference is `{"sandbox": "…", "job": "…", "after": "…"}`. `after` is the
`next` of the last output that you used, and the next `stream` begins there.
Without it, or when it is null or empty, that is the start. `next` counts bytes,
so save it with `stdoutRaw` and `stderrRaw`: the text of a chunk leaves out a
character that is still incomplete.
The reference holds no key and no address, so the other program signs in
itself. Its key needs `result`, and `logs` for the stream. The job has the
sandbox's ID as `sandboxId`, and `api.get` reads the sandbox. This never runs
the command again.

**For a sandbox you already have**, the job ID is enough. `box.jobs.list()` finds
it if you lost it, and `box.jobs.get(id, { after })` goes on with the command:

```ts
for await (const { id, submittedAt, expired } of box.jobs.list()) console.log(submittedAt, id, expired);

const job = await box.jobs.get(id, { after }); // Without `after`, from the start.
for await (const chunk of job.stream()) process.stdout.write(chunk.stdoutRaw);
const { state, exitCode } = await job.wait();
```

The list has the newest first, and also works for a stopped or paused sandbox. It
asks for more only as you go on. It never says what a command ran or printed.
A submission can appear in the list even if the sandbox was too busy to run it.
`expired` means that Heaven no longer keeps its output. The list needs `logs`, and
`get` needs `result`. `box.result(id)` and `box.logs(id, after)` read a command
once.

With `wait: false`, `create` returns as soon as Heaven has accepted the
sandbox, and it is up to you to delete it. Save `box.run`, and go on waiting
with `await (await api.getRun(run)).wait()`.

[examples/process.ts](examples/process.ts) has a whole program for this and for live input.

## Time limits

A command and a sandbox have no time limit of their own. These set one, each for
something else:

| Option | What it limits | What happens then |
| --- | --- | --- |
| `queueTimeoutSeconds` | How long a start waits for room | The start ends and costs nothing. Throws `SandboxFailed`, with `err.handle.reason.code` `queue_expired` |
| `timeoutMs` | How long this call waits | The work goes on. Throws `SandboxTimeout`, and `err.handle.wait()` waits again. Only `create` and `fork` delete a new sandbox that did not start |
| `signal` | The same, when you abort it | The same, but it throws the signal's reason. If a new sandbox can still be there, `create`, `fork` and `getOrCreate` throw `SandboxAborted` |
| `executionTimeoutSeconds` | How long a command runs, whoever waits for it | Heaven cancels the command and keeps its output. Its `state` is `cancelled` with the `reason.code` `execution_timeout`, with or without an `exitCode` |
| `stdinTimeoutSeconds` | How long a command waits for more input | Heaven cancels the command. Its `state` is `cancelled`, with or without an `exitCode` |
| `stopAfterSeconds` | How long the sandbox runs | It stops and keeps its files |

## Errors and retries

When Heaven is busy or restarting, or when the connection is lost, the SDK
sends the request again up to three times. It waits a little longer each
time, and at least as long as Heaven asks for. No repeat is done twice:
changes carry an idempotency key, and a cancel, a copy and command input go by
their own IDs and offsets instead. Set `maxRetries` to change the
number.

A wait, a stream or a copy that has begun goes on for up to 5 minutes while
Heaven cannot be reached, also when a proxy answers for it.
So a start that Heaven accepted is followed to its end with the same ID, and
nothing is created twice or deleted by mistake.

A `HeavenError` has a `code` to branch on and a `message` to show.

| Code | What it means |
| --- | --- |
| `insufficient_credit` | The workspace needs more credit. `missingMicros` says how much, in millionths of a US dollar. |
| `permission_missing` | The key lacks `permission`. |
| `name_taken` | Another sandbox or snapshot has this name. `getOrCreate` takes the sandbox that is there. |
| `wrong_state` | The sandbox is in `state`, which rules this out. |
| `memory_saved` | The sandbox is paused with its programs. Resume it, or start it with `discardMemory`. |
| `file_refused` | The file or folder could not be copied or changed. The message says why. |
| `path_not_found` | `box.fs` found nothing at this path, or the folder for a new one is missing. A `write` of up to 1 MiB throws `file_refused` for that folder. |
| `outcome_unknown` | The sandbox did not confirm a change of `box.fs`, so it may have been made. Look at the path first, and see [below](#when-a-change-may-have-been-made). |
| `no_answer` | No usable answer came back. If it was a change, see [below](#when-a-change-may-have-been-made). |
| `unavailable` | Heaven could not answer just now, for example while it restarts. If it was a change, see [below](#when-a-change-may-have-been-made). |
| `sandbox_failed` | The sandbox ended in another state than you asked for. `handle` is the sandbox. |
| `job_failed` | The command has no exit code, for example because the sandbox stopped. `handle` is the command. |
| `cleanup_failed` | A sandbox that did not start, or one from `withSandbox` or `runBatch`, could not be deleted. Delete `sandbox` yourself. `cause` says why, and `suppressed` is what had failed before. If `runBatch` left several, the message names each. |
| `stdin_offset` | The command can already have input, or your `offset` is not where its input goes on. `err.offset` is how much it has. |
| `stdin_conflict` | A write failed and may have arrived in part, so say with `offset` where you go on. Or something else writes to the command as well. |
| `stdin_closed` | The command took no more input before all of it was known to have arrived. |
| `aborted` | A `create`, `fork` or `getOrCreate` was aborted, and its sandbox can still run. `handle` is the sandbox, if Heaven had answered. |

See [all codes](https://heaven.dev/docs/reference/retries), and keep a default
branch, because Heaven can add some. An error also has `idempotencyKey`, how
many `attempts` the SDK made, `retryAfterSeconds` when the same request can
still work later, and `details` with anything else that Heaven said.

A wait that takes too long throws `SandboxTimeout`, and
`await err.handle.wait()` goes on waiting. `err.handle.reason` says what a
start waits for, such as `waiting_for_capacity`.

### When a change may have been made

`err.outcomeUnknown` is true when a call failed but its change may have been
made: an answer was lost or unusable, Heaven answered 503, which it can do after
it accepted the change, or Heaven said that an earlier request with this key was
sent on. It stays true if a later try was refused with another code, such as
`too_many_requests`. It is never true for a read, or when Heaven only refused.

Send the same change again with the same key. You get what the first one made,
or it is made now. A new key can make it, and charge for it, twice:

```ts
import { HeavenError } from "@heavendotdev/sdk";

const copy = { name: "web-copy", labels: { team: "web" } };
try {
  await stopped.fork(copy);
} catch (err) {
  if (!(err instanceof HeavenError) || !err.outcomeUnknown) throw err;
  await stopped.fork({ ...copy, idempotencyKey: err.idempotencyKey });
}
```

After an `exec`, `err.job` is the ID of the command if it was started, because
its key becomes its ID. A job's `cancel` takes no key and can be made again as it
is, and `writeStdin` with `err.offset`.

Two are different, so look at the path first, and make the change again only if it
is not there:

- **The code `outcome_unknown`.** The sandbox did not confirm that it changed the
  file, and the same key only gets that answer again. Use a new key.
- **A copy into the sandbox**: `upload`, `copyFromLocal` and a `box.fs.write` of more
  than 1 MiB. It has no key, all or part of it may be in place, and by the next one
  another program can have changed the files.

If your repeat is refused, the first call can still have made the change, also
when the repeat's own flag is not set. An aborted call throws the signal's own
reason and cannot say, so pass an `idempotencyKey` of your own if you may have
to ask. Only `create`, `fork` and `getOrCreate` can: they give Heaven 10 more
seconds to answer, and then throw `SandboxAborted` with the key.

A key belongs to one operation. Use it again only to repeat that operation, and
not from two programs at the same time. A repeated `create` or `fork` never
deletes a sandbox that it saw in any state but `queued` and `starting`, and the
error says that it is still there. But one that is still waiting to start is
deleted when the call gives up, also if another program waits for it with the
same key. For a sandbox that several programs use, call `getOrCreate`.

## More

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
| `waitDurable()`, `checkpoint` | Not needed. The save is ready once the stop or pause returns |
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
