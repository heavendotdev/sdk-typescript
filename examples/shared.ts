// Use one sandbox from several programs, by its name.
import { fileURLToPath } from "node:url";
import { Heaven, type Sandbox } from "../src/index.ts";

/**
 * Get the sandbox with this name running, whoever made it. It keeps its
 * files, and a paused one also its programs. Where that is not possible,
 * this throws and changes nothing more.
 */
export async function running(client: Heaven, name: string): Promise<Sandbox> {
  let { sandbox } = await client.sandboxes.getOrCreate(name);
  sandbox = await sandbox.wait(); // Another program can be starting, pausing or stopping it.
  if (sandbox.state === "paused") sandbox = await sandbox.resume();
  if (sandbox.state === "stopped") sandbox = await sandbox.start();
  if (sandbox.state !== "running") throw new Error(`Sandbox ${sandbox.id} is ${sandbox.state}. ${sandbox.reason?.message ?? ""}`);
  return sandbox;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const box = await running(new Heaven(), "shared");
  console.log((await box.exec("uptime")).stdout.trimEnd());
  await box.pause(); // Its programs and files stay. Pause it only when no other program needs it now.
}
