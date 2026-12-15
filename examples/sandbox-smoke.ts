// Run only against an ephemeral project with test credit.
import assert from "node:assert/strict";
import { Heaven } from "../src/index.ts";

const baseUrl = process.env.HEAVEN_TEST_ORIGIN;
assert(baseUrl && process.env.HEAVEN_API_KEY, "Set HEAVEN_TEST_ORIGIN and HEAVEN_API_KEY");
const api = new Heaven({ baseUrl }).sandboxes;
const project = await api.project();
assert.equal(project.selected, project.project.id);
const size = process.env.HEAVEN_TEST_MEMORY_SIZE;
const options = { size, requestId: "smoke-" + crypto.randomUUID(), seconds: 60, wait: false };
const accepted = await api.create(options);
try {
  const retry = await api.create(options);
  assert.equal(retry.id, accepted.id);
  assert.equal(retry.ticket, accepted.ticket);
  const box = await (await api.ticket(accepted.ticket)).wait();
  assert.equal(box.status.phase, "running");
  assert.equal((await api.connect(box.id)).id, accepted.id);
  assert((await api.list()).some((entry) => entry.id === box.id));
  const file = "/var/tmp/heaven-sdk-smoke";
  const bytes = Uint8Array.of(0, 255, 65);
  assert.equal(await box.writeFile(file, bytes), bytes.length);
  assert.deepEqual(await box.readFile(file), bytes);
  const job = await box.exec("printf smoke", { wait: false });
  const result = await (await box.result(job.job)).wait();
  assert.equal(result.exitCode, 0);
  assert.equal(result.text, "smoke");
  const logs = await box.logs(job.job);
  assert.deepEqual(logs.output, result.output);
  assert.equal(logs.next, 5);
  assert.equal(typeof (await api.wallet()).available, "number");
  assert.equal((await box.stop()).status.persistence, "files");
  assert.equal((await box.start({ size, seconds: 60 })).status.phase, "running");
  assert.deepEqual(await box.readFile(file), bytes);
  if (size) {
    assert.equal((await box.suspend()).status.persistence, "memory");
    assert.equal((await box.resume({ size, seconds: 60 })).status.phase, "running");
  }
} finally {
  await accepted.delete();
}
