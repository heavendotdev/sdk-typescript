// Run only against an ephemeral project with test credit.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Heaven } from "../src/index.ts";

const baseUrl = process.env.HEAVEN_TEST_ORIGIN;
assert(baseUrl && process.env.HEAVEN_API_KEY, "Set HEAVEN_TEST_ORIGIN and HEAVEN_API_KEY");
const api = new Heaven({ baseUrl }).sandboxes;
const project = await api.project();
assert.equal(project.selected, project.project.id);
const memory = process.env.HEAVEN_TEST_MEMORY_SIZE;
const options = { size: memory, idempotencyKey: "smoke-" + crypto.randomUUID(), stopAfterSeconds: 60, labels: { test: "smoke" } };
const accepted = await api.create(options);
try {
  const retry = await api.create({ ...options, wait: false });
  assert.equal(retry.id, accepted.id);
  assert.equal(retry.run, accepted.run);
  await retry.wait();
  const box = await api.getRun(accepted.run!);
  assert.equal(box.state, "running");
  assert.equal((await api.get(box.name)).id, accepted.id);
  assert((await api.list({ state: "running", labels: { test: "smoke" } })).some((entry) => entry.id === box.id));
  const file = "/var/tmp/heaven-sdk-smoke";
  const bytes = Uint8Array.of(0, 255, 65);
  assert.equal(await box.writeFile(file, bytes), bytes.length);
  assert.deepEqual(await box.readFile(file), bytes);
  const job = await box.exec("printf smoke", { wait: false });
  const result = await (await box.result(job.id)).wait();
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "smoke");
  assert.equal((await box.logs(job.id, result.next)).stdout, "");
  assert.equal(typeof (await api.wallet()).available_micros, "number");
  assert.equal((await box.stop()).state, "stopped");
  assert.equal((await box.stop()).state, "stopped");
  assert.equal((await box.start({ stopAfterSeconds: 60 })).state, "running");
  assert.deepEqual(await box.readFile(file), bytes);
  // The rest needs a real virtual machine.
  if (memory) {
    const timed = (await box.update({ idleTimeoutSeconds: 600, stopAfterSeconds: 3600 })).status;
    assert(timed.idle_timeout_seconds === 600 && timed.stop_at);
    const open = (await box.update({ stopAfterSeconds: 0 })).status;
    assert(open.idle_timeout_seconds === 600 && !open.stop_at);
    // A folder goes in, a command reads it and answers live, and the folder comes out.
    const local = await mkdtemp(join(tmpdir(), "heaven-smoke-"));
    try {
      await writeFile(join(local, "in.txt"), "in\n");
      assert.deepEqual(await box.upload(local, "smoke"), { files: 1, skipped: [], changed: [] });
      let live = "";
      const made = await box.exec('cat in.txt - > out.txt; printf %s "$WHO"; echo problem >&2; exit 3', {
        cwd: "/work/smoke", env: { WHO: "smoke" }, stdin: Uint8Array.of(255, 10), onStdout: (text) => live += text,
      });
      assert.deepEqual([made.exitCode, made.stdout, made.stderr, live], [3, "smoke", "problem\n", "smoke"]);
      assert.equal((await box.download("smoke", join(local, "back"))).files, 2);
      assert.deepEqual(new Uint8Array(await readFile(join(local, "back", "out.txt"))), Uint8Array.of(105, 110, 10, 255, 10));
    } finally {
      await rm(local, { recursive: true });
    }
    assert.equal((await (await box.exec("sleep 600", { wait: false })).cancel({ force: true })).state, "cancelled");
    assert.equal((await box.pause()).state, "paused");
    await assert.rejects(box.start(), { code: "memory_saved" });
    assert.equal((await box.resume({ stopAfterSeconds: 60 })).state, "running");
  }
} finally {
  assert.equal((await accepted.delete()).state, "deleted");
}
