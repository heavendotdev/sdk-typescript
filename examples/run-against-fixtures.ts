// Run the example without a key, a network or a charge.
import { job, refusal, sandbox, serve } from "../test/server.ts";
import { main } from "./usage.ts";

const { heaven, paths } = serve((req) => {
  if (req.method === "DELETE") return sandbox("deleted");
  if (req.url.pathname === "/v2/sandboxes") return sandbox("running");
  if (req.json?.command === "uname -s") return job("finished", { stdout: "Linux\n" });
  return refusal(404, "not_found");
});
await main(heaven);
if (!paths().at(-1)?.startsWith("DELETE /v2/sandboxes/s")) throw new Error("The example left its sandbox running");
