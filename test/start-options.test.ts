// The labels that a fork takes.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Heaven, Sandbox, SandboxForkOptions } from "../src/index.ts";
import { sandbox, serve } from "./server.ts";

/** The body of the change that `call` makes. */
async function sent(call: (heaven: Heaven, box: Sandbox) => Promise<unknown>) {
  const replies = [sandbox("stopped", { labels: { run: "7", team: "web" } }), sandbox("running", { sandbox: "c" })];
  const { heaven, seen } = serve(() => replies.shift()!);
  await call(heaven, await heaven.sandboxes.get("s"));
  return seen[1]!.json;
}

test("Heaven copies a fork's labels only when asked", async () => {
  const fork = (options: SandboxForkOptions = {}) => sent((_, box) => box.fork({ name: "copy", ...options }));
  assert(!("copy_labels" in await fork()));
  assert(!("copy_labels" in await fork({ labels: {} })));
  assert(!("copy_labels" in await fork({ copyLabels: false, labels: { run: "8" } })));
  assert.deepEqual(await fork({ copyLabels: true }), { name: "copy", copy_labels: true, source_run: "r" });
  assert.deepEqual(await fork({ copyLabels: true, labels: { run: "8", team: "" } }),
    { name: "copy", labels: { run: "8", team: "" }, copy_labels: true, source_run: "r" });
});
