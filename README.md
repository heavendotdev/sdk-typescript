# Heaven TypeScript SDK

Create Linux sandboxes and run commands in them from TypeScript.

## Install

```sh
npm install @heavendotdev/sdk
```

Use Node.js 20.3 or newer, Deno or Bun, and run your program as an ES module.

## Sign in

On your computer, the SDK uses the CLI's sign-in and the project you chose
with `hvn project use`. [Install the CLI](https://heaven.dev/docs/cli#install)
and sign in once:

```sh
hvn auth login
```

In an app, a CI job or on a server, set `HEAVEN_API_KEY` to a
[project key](https://heaven.dev/docs/keys#create). The first program needs the
permissions `create`, `status`, `exec`, `result` and `delete`. A key can spend
your credit, so never send one to a browser.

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

It creates a sandbox, runs `uname -s` in it, prints `Linux` and deletes the
sandbox at the end, also when your code fails. It costs less than a cent.

If the delete fails, you get an error and the sandbox can still be there. A
program that is killed deletes nothing. The end time limits what that costs:
Heaven stops the sandbox 5 minutes after it started. Its files stay, for free,
until you delete it.

## Read the result

```ts
const job = await box.exec("npm test", {
  cwd: "/work/app",
  env: { CI: "1" },
  onStdout: (text) => { process.stdout.write(text); },
});
if (job.state !== "finished" || job.exitCode !== 0) throw new Error(job.stderr);
```

`exec` runs a line of bash as root and waits until it ends. A command that
fails still returns a result. It succeeded when its `state` is `finished` and
its exit code is 0.

To pass text that you didn't write, such as a file name, give each argument to
`execArgv`. Bash runs none of it:

```ts
await box.execArgv(["grep", "-rnF", "--", text, "/work/app"]);
```

## Come back to a command

```ts
const box = await api.create({ stopAfterSeconds: 3600 });
const job = await box.exec("npm test", { wait: false });
console.log(box.id, job.id);
```

With `wait: false`, `exec` returns once the command has started. The command
and its sandbox go on when your program ends. Another program finds them by
their IDs:

```ts
const box = await api.get(sandboxId);
const job = await (await box.jobs.get(jobId)).wait();
console.log(job.stdout);
await box.delete();
```

`await job.cancel()` ends a command and everything it started.

## Read and write files

```ts
await box.fs.write("/work/app/config.json", JSON.stringify(config));
const data = await box.fs.read("/work/app/config.json");
await box.fs.copyFromLocal("./app", "/work/app");
await box.fs.copyToLocal("/work/app/dist", "./dist");
```

A key needs the `files` permission. `write` replaces the whole file, and its
folder must exist. The copies take a file or a whole folder of any size.

## Pause, stop and resume

```ts
const paused = await box.pause(); // Keeps memory, programs and files.
const resumed = await paused.resume();
const stopped = await resumed.stop(); // Keeps the files.
const started = await stopped.start();
await started.delete(); // Removes the files too.
```

Each call returns the sandbox in its new state. A paused or stopped sandbox
costs nothing. To pause it after an hour without use, call
`box.update({ idleTimeoutSeconds: 3600 })`.

## Open a preview

```ts
const heaven = new Heaven();
const web = await box.preview(3000);
const page = await fetch(web.origin + "/", { headers: heaven.previewHeaders() });
```

`web.url` opens the app on port 3000 in a browser, for people in the project. A
program needs a key with the `preview` permission.

## Errors

```ts
import { HeavenError } from "@heavendotdev/sdk";

try {
  await api.create({ name: "worker" });
} catch (err) {
  if (!(err instanceof HeavenError) || err.code !== "insufficient_credit") throw err;
  console.error(err.message);
}
```

An error from Heaven has a `code` to branch on and a `message` to show. The SDK
sends a request again up to five times when Heaven is busy or the connection
is lost. A call that failed can still have made its change. Then
`err.outcomeUnknown` is true, and the same call with `err.idempotencyKey` gets
what became of the first one. See [retries](https://heaven.dev/docs/reference/retries#retry).

The [SDK guide](https://heaven.dev/docs/sdks) has the rest.
