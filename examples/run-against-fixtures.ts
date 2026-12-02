// Runs examples/usage.ts against a loopback stand-in for Heaven that
// answers what the lobby answered for the docs, so it runs anywhere
// without a key and spends nothing: `npm run example`.
import { fixture, serve } from "../test/server.ts";
import { main } from "./usage.ts";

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
  await main(heaven, "my-site", "web");
  console.log(`(${seen.length} requests to a loopback stand-in for ${heaven.baseUrl})`);
} finally {
  await close();
}
