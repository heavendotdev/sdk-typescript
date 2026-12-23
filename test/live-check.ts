// Check the SDK against a real Heaven website on loopback, through a relay
// that loses answers and stands in for an outage.
//
//   HEAVEN_TEST_ORIGIN=http://127.0.0.1:PORT HEAVEN_API_KEY=... node test/live-check.ts
//
// It makes one sandbox and deletes it. Each change is checked to happen
// once: the website joins repeats by their idempotency key, and the test
// controller behind it fails on a second create. HEAVEN_SDK_MODULE names
// the package to test, such as @heavendotdev/sdk once it is installed.
import assert from "node:assert/strict";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import type * as SDK from "../src/index.ts";

const { Heaven }: typeof SDK = await import(process.env.HEAVEN_SDK_MODULE ?? "../src/index.ts");
const origin = new URL(process.env.HEAVEN_TEST_ORIGIN!);
const apiKey = process.env.HEAVEN_API_KEY!;

/** `undefined` passes a request on, `"lose"` passes it on and drops the answer, and a reply answers in Heaven's place. */
type Action = undefined | "lose" | { status: number; body: string };
let rule: (method: string, path: string) => Action = () => undefined;
const seen: [string, string, string | undefined][] = [];

const relay = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    const path = new URL(req.url!, origin).pathname;
    seen.push([req.method!, path, req.headers["idempotency-key"] as string | undefined]);
    const action = rule(req.method!, path);
    if (typeof action === "object") {
      res.writeHead(action.status, { "Content-Type": "application/json" }).end(action.body);
      return;
    }
    const headers: IncomingHttpHeaders = { ...req.headers, host: origin.host };
    delete headers.connection;
    const upstream = request({ host: origin.hostname, port: origin.port, method: req.method, path: req.url, headers }, (answer) => {
      const body: Buffer[] = [];
      answer.on("data", (chunk: Buffer) => body.push(chunk));
      answer.on("end", () => {
        if (action === "lose") return void req.socket.destroy();
        const out = { ...answer.headers };
        delete out.connection;
        delete out["transfer-encoding"];
        res.writeHead(answer.statusCode!, out).end(Buffer.concat(body));
      });
    });
    upstream.end(Buffer.concat(chunks));
  });
});
await new Promise<void>(resolve => relay.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;

const count = (method: string, path: string) => seen.filter(([m, p]) => m === method && p === path).map(([, , key]) => key);

/** Requests whose path has `part` fail for this long from now. */
function outage(ms: number, reply: { status: number; body: string }, part = "/v2/runs/"): typeof rule {
  const end = performance.now() + ms;
  return (_, path) => path.includes(part) && performance.now() < end ? reply : undefined;
}

const api = new Heaven({ apiKey, baseUrl }).sandboxes;
await api.project();

// The answer to the create is lost after the website made the sandbox, and
// its status reads fail for eight seconds.
let lost = false;
rule = (method, path) => {
  if (method !== "POST" || path !== "/v2/sandboxes" || lost) return undefined;
  lost = true;
  rule = outage(8000, { status: 530, body: "<html>error code: 1033</html>" });
  return "lose";
};
let began = performance.now();
const box = await api.create({ idempotencyKey: "smoke-" + crypto.randomUUID(), stopAfterSeconds: 120, labels: { test: "live" } });
try {
  assert.equal(box.state, "running");
  assert(performance.now() - began >= 8000, "the create did not outlast the outage");
  const creates = count("POST", "/v2/sandboxes");
  assert(creates.length === 2 && new Set(creates).size === 1, `the create was not sent again with its key: ${creates}`);
  assert.deepEqual(count("DELETE", `/v2/sandboxes/${box.id}`), [], "the SDK deleted the sandbox it was waiting for");
  assert.deepEqual((await api.list({ labels: { test: "live" } })).map(b => b.id), [box.id]);

  // The answer to a command is lost after it started: the same job. Then
  // a proxy in between fails for three seconds while the output is read,
  // which goes on where it was.
  let lostExec = false;
  rule = (_, path) => path.endsWith("/exec") && !lostExec ? (lostExec = true, "lose") : undefined;
  const job = await box.exec("printf smoke", { wait: false });
  assert.deepEqual(count("POST", `/v2/sandboxes/${box.id}/exec`), [job.id, job.id]);
  rule = outage(3000, { status: 502, body: "<html>Bad Gateway</html>" }, "/jobs/");
  began = performance.now();
  let output = "";
  for await (const chunk of job.stream()) output += chunk.stdout;
  assert.equal(output, "smoke");
  assert(performance.now() - began >= 3000, "the read did not outlast the proxy's outage");

  // Calls at once get their own answers.
  rule = () => undefined;
  const project = (await api.project()).project.id;
  const answers = await Promise.all(Array.from({ length: 48 }, (_, n) =>
    n % 3 === 0 ? api.get(box.id).then(b => b.id) : n % 3 === 1 ? api.project().then(p => p.project.id) : box.result(job.id).then(j => j.id)));
  assert.deepEqual(answers, Array.from({ length: 48 }, (_, n) => [box.id, project, job.id][n % 3]));

  // The answer to a stop is lost: it is sent again with its key and ends
  // stopped. The test controller ends a stop and a start at once, so only
  // the create above waits for status reads.
  let lostStop = false;
  rule = (_, path) => path.endsWith("/stop") && !lostStop ? (lostStop = true, "lose") : undefined;
  assert.equal((await box.stop()).state, "stopped");
  const stops = count("POST", `/v2/sandboxes/${box.id}/stop`);
  assert(stops.length === 2 && new Set(stops).size === 1, `the stop was not sent again with its key: ${stops}`);
  rule = () => undefined;
  assert.equal((await box.start({ stopAfterSeconds: 120 })).state, "running");
} finally {
  rule = () => undefined;
  assert.equal((await box.delete()).state, "deleted");
  relay.close();
  relay.closeAllConnections();
}
console.log(`Live check passed for ${seen.length} requests; the sandbox was deleted.`);
