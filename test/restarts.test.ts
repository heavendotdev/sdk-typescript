// A restart from the inside and a node that stopped answering are reported,
// and change nothing that the SDK does.
import assert from "node:assert/strict";
import { test } from "node:test";
import { clock, refusal, sandbox, serve, type Reply } from "./server.ts";

const AT = "2026-12-22T14:02:05.000Z";
const restarted = { code: "restarted_inside", message: "It restarted from the inside, so the programs in it ended and you need to start them again, but its files are kept." };
const silent = { code: "node_not_responding", message: "The node it runs on does not answer, so Heaven is waiting for it to confirm how long the sandbox ran, and charges that time once it does." };
const hung = { code: "not_responding", message: "It does not respond." };

/** Answers in order. */
function script(...replies: Reply[]) {
  return serve(() => replies.shift() ?? refusal(500, "not_scripted"));
}

const list = (...boxes: Reply[]): Reply => ({ json: { sandboxes: boxes.map(b => (b as { json: unknown }).json), next_cursor: null } });

test("a Heaven that does not report restarts, or null, means no known restart", async () => {
  const old = sandbox("running");
  assert(!("restarted_at" in old.json), "the stand-in answers as a Heaven from before restarts were reported");
  const { heaven, paths } = script(old, list(old), old, sandbox("running", { restarted_at: null }));
  const api = heaven.sandboxes;
  for (const box of [await api.get("s"), ...await api.list(), await api.getRun("r"), await api.get("s")]) {
    assert.equal(box.restartedAt, undefined);
    assert.equal(box.state, "running");
  }
  assert.deepEqual(paths(), ["GET /v2/sandboxes/s", "GET /v2/sandboxes?limit=200", "GET /v2/runs/r", "GET /v2/sandboxes/s"]);
});

test("a restart from the inside is read on the sandbox, in a list and on its run, and is only reported", async () => {
  const box = sandbox("running", { restarted_at: AT, reason: restarted });
  const { heaven, paths } = script(box, list(box), box);
  const api = heaven.sandboxes;
  for (const read of [await api.get("s"), ...await api.list(), await api.getRun("r")]) {
    assert.equal(read.state, "running");
    assert.equal(read.restartedAt, AT);
    assert.equal(read.status.restarted_at, AT);
    assert.deepEqual(read.reason, restarted);
  }
  assert.equal(paths().length, 3, "a read of a restarted sandbox sent something more");
});

test("a run that ended keeps its time, and the next run begins without one", async (t) => {
  clock(t);
  const { heaven, seen, paths } = script(
    sandbox("stopped", { restarted_at: AT }),
    sandbox("starting", { run: "r2", restarted_at: null }),
    sandbox("running", { run: "r2", restarted_at: null }),
  );
  const stopped = await heaven.sandboxes.get("s");
  assert.equal(stopped.restartedAt, AT);
  const started = await stopped.start();
  assert.equal(started.state, "running");
  assert.equal(started.restartedAt, undefined);
  assert.deepEqual(paths(), ["GET /v2/sandboxes/s", "POST /v2/sandboxes/s/start", "GET /v2/runs/r2?wait_seconds=20"]);
  assert.deepEqual(seen[1]!.json, {});
});

test("an old Heaven's restarted_inside after a resume is no restart", async (t) => {
  clock(t);
  // Before restarts were reported, the code meant that a resume booted from the files.
  const { heaven } = script(sandbox("paused"), sandbox("running", { reason: restarted }));
  const box = await (await heaven.sandboxes.get("s")).resume();
  assert.equal(box.state, "running");
  assert.equal(box.reason?.code, "restarted_inside");
  assert.equal(box.restartedAt, undefined);
});

test("a silent node is not a hung sandbox, and waits, stops and deletes go on as always", async (t) => {
  clock(t);
  // A start ends once it runs, also while its node is silent: nothing is sent again.
  {
    const { heaven, paths } = script(sandbox("stopped"), sandbox("starting", { run: "r2" }), sandbox("running", { run: "r2", reason: silent }));
    const box = await (await heaven.sandboxes.get("s")).start();
    assert.equal(box.state, "running");
    assert.equal(box.reason?.code, "node_not_responding");
    assert.deepEqual(paths().filter(p => p.startsWith("POST")), ["POST /v2/sandboxes/s/start"]);
  }
  // A stop waits for the node, and ends stopped.
  {
    const { heaven, paths } = script(
      sandbox("running", { reason: silent }),
      sandbox("stopping", { reason: silent }), sandbox("stopping", { reason: silent }), sandbox("stopping", { reason: silent }),
      sandbox("stopped"),
    );
    const running = await heaven.sandboxes.get("s");
    assert.notEqual(running.reason?.code, hung.code);
    const box = await running.stop();
    assert.equal(box.state, "stopped");
    assert.deepEqual(paths().filter(p => !p.startsWith("GET")), ["POST /v2/sandboxes/s/stop"]);
  }
  // A delete too.
  {
    const { heaven, paths } = script(sandbox("deleting", { reason: silent }), sandbox("deleting", { reason: silent }), sandbox("deleted"));
    const box = await heaven.sandboxes.get("s");
    assert.equal(box.state, "deleting");
    assert.equal((await box.delete()).state, "deleted");
    assert.deepEqual(paths().filter(p => !p.startsWith("GET")).map(p => p.split("?")[0]), ["DELETE /v2/sandboxes/s"]);
  }
  // A hung sandbox keeps its own code.
  const { heaven } = script(sandbox("running", { reason: hung }));
  assert.equal((await heaven.sandboxes.get("s")).reason?.code, "not_responding");
});
