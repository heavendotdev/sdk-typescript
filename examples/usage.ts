// Run hvn auth login once or set HEAVEN_API_KEY.
import { fileURLToPath } from "node:url";
import { Heaven } from "../src/index.ts";

export async function main(client: Heaven): Promise<void> {
  await client.sandboxes.withSandbox({ stopAfterSeconds: 300 }, async (box) => {
    const job = await box.exec("uname -s");
    if (job.exitCode !== 0) throw new Error(job.stderr);
    console.log(job.stdout.trimEnd());
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(new Heaven());
