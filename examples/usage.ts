// Run hvn auth login once or set HEAVEN_API_KEY.
import { fileURLToPath } from "node:url";
import { Heaven } from "../src/index.ts";

export async function main(client: Heaven): Promise<void> {
  const api = client.sandboxes;
  await api.withSandbox({ seconds: 60 }, async (box) => {
    const job = await box.exec("uname -s", { wait: false });
    const result = await (await box.result(job.job)).wait();
    if (result.exitCode !== 0) throw new Error(result.text);
    console.log(result.text.trimEnd());
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(new Heaven());
