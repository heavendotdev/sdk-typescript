// Create a Computer, wait for it, run a command in it, and delete it.
//
//   HEAVEN_API_KEY=heaven1... node examples/legacy-computers.ts my-scratch [POOL]
//
// The key needs `create`, `exec`, `delete` and `operation view`
// (`view` too, for the list). Without a POOL it uses your default pool.
import { fileURLToPath } from "node:url";
import { Heaven, HeavenError } from "../src/index.ts";

export async function main(heaven: Heaven, name: string, pool?: string): Promise<void> {
  const { total } = await heaven.computers.list({ limit: 1 });
  console.log(`You can reach ${total} Computers.`);

  // A request ID made before sending: if the answer is lost, sending the
  // same create with it answers the first create and never makes a second.
  const created = await heaven.computers.create({ name, pool });
  if (!("operation" in created)) throw new Error("expected one Computer");
  console.log(`Creating ${created.name} (request ${created.request_id}).`);

  const op = await heaven.operations.wait(created.operation.id, { timeoutMs: 5 * 60_000 });
  if (op.state !== "complete") {
    // `accepted` here is still going, never failed.
    console.log(`Create is ${op.state}: ${op.message ?? "see heaven operation view " + op.id}`);
    return;
  }

  const run = await heaven.exec(name, "uname -sr");
  console.log(`exit ${run.exitCode}: ${run.text().trim()}`);

  const removed = await heaven.computers.delete(name);
  for (const r of removed.results ?? []) console.log(`Deleting ${r.computer.name}: ${r.operation?.state ?? r.error?.message}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [name, pool] = process.argv.slice(2);
  if (!name) {
    console.error("usage: node examples/legacy-computers.ts NAME [POOL]");
    process.exit(2);
  }
  try {
    await main(new Heaven(), name, pool);
  } catch (err) {
    if (!(err instanceof HeavenError)) throw err;
    // Branch on kind; show the message; quote the request ID to support.
    console.error(`${err.kind}: ${err.message}`);
    if (err.action) console.error(`Run: heaven ${err.action.line}`);
    if (err.url) console.error(err.url);
    process.exit(1);
  }
}
