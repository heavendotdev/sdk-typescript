// Run the sandbox and legacy examples on loopback without a key or charges.
import { fixture, serve } from "../test/server.ts";
import { main } from "./usage.ts";
import { main as legacy } from "./legacy-computers.ts";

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

const answers: Record<string, string> = {
  "GET /v1/computer/": "computers/view",
  "POST /v1/computer/create": "computers/create",
  "GET /v1/operation/": "operations/read",
  "POST /v1/computer/exec": "exec/run",
  "POST /v1/computer/delete": "computers/delete",
};
const { heaven, seen, close } = await serve((req) => {
  const key = answers[`${req.method} ${req.url.pathname}`];
  return key ? { json: fixture(key) } : { status: 404, json: { version: 1, error: { kind: "not_found", message: "Not in the fixtures." } } };
});
try {
  await legacy(heaven, "my-site", "web");
  console.log(`(${seen.length} requests to a loopback stand-in for ${heaven.baseUrl})`);
} finally {
  await close();
}
