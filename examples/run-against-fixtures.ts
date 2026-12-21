// Run the sandbox example on loopback without a key or charges.
import { serve } from "../test/server.ts";
import { main } from "./usage.ts";

const box = { sandbox: "s", ticket: "t", phase: "running" };
let job: string | undefined;
let deleted = false;
const sandbox = await serve((req) => {
  const path = req.url.pathname;
  if (req.method === "POST" && path === "/v1/sandboxes") return { json: box };
  if (req.method === "POST" && path === "/v1/sandboxes/s/exec" && req.json.command === "uname -s") {
    job = req.json.job;
    return { status: 202, json: { sandbox: "s", job, pending: true } };
  }
  if (req.method === "GET" && job && path === `/v1/sandboxes/s/jobs/${job}`) {
    return { json: { sandbox: "s", job, exit_code: 0, output: Buffer.from("Linux\n").toString("base64") } };
  }
  if (req.method === "DELETE" && path === "/v1/sandboxes/s") {
    deleted = true;
    return { json: { ...box, phase: "closed", outcome: "destroyed" } };
  }
  return { status: 404, json: { error: "Unknown sandbox request" } };
});
try {
  await main(sandbox.heaven);
  if (!deleted) throw new Error("The example left its sandbox running");
} finally {
  await sandbox.close();
}
