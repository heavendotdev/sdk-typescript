// Answer a command while it runs, and go on with one from another program.
import { fileURLToPath } from "node:url";
import { Heaven, type Sandbox, type SandboxJob, type SandboxJobReference } from "../src/index.ts";

/** Sort numbers with a program that waits for its input to end. */
export async function sorted(box: Sandbox, numbers: Iterable<number>): Promise<number[]> {
  const job = await box.execArgv(["sort", "-n"], { stdinOpen: true, stdinTimeoutSeconds: 60, wait: false });
  for (const n of numbers) await job.writeStdin(`${n}\n`); // Throws stdin_closed if it ended early.
  await job.closeStdin();
  const { state, exitCode, stdout, stderr } = await job.wait();
  // A command whose input stopped coming is cancelled, and can still exit with 0.
  if (state !== "finished" || exitCode !== 0) throw new Error(`sort is ${state} with exit code ${exitCode}. ${stderr}`);
  return stdout.trim().split("\n").map(Number);
}

/**
 * Follow a command from where its reference says. `save` gets a new
 * reference after each piece of output that `print` has had, so the next
 * program goes on right after it. `print` gets bytes, because one program
 * can end in the middle of a character that the next one completes.
 */
export async function follow(
  client: Heaven, saved: string, print: (stdout: Uint8Array, stderr: Uint8Array) => void, save: (reference: string) => Promise<void>,
): Promise<SandboxJob> {
  const job = await client.sandboxes.job(JSON.parse(saved) as SandboxJobReference);
  for await (const chunk of job.stream()) {
    if (chunk.truncated) console.error("Some output is missing here.");
    print(chunk.stdoutRaw, chunk.stderrRaw);
    await save(JSON.stringify(chunk.reference(chunk.next)));
  }
  return job.wait();
}

export async function main(client: Heaven): Promise<void> {
  await client.sandboxes.withSandbox({}, async (box) => {
    console.log(await sorted(box, [30, 4, 100]));

    const job = await box.exec("for i in 1 2 3; do echo $i; sleep 1; done", { wait: false });
    let reference = JSON.stringify(job.reference());
    const { state, exitCode } = await follow(client, reference, (stdout) => process.stdout.write(stdout), async (next) => { reference = next; });
    console.log(`It is ${state} with exit code ${exitCode}. The last reference is ${reference}`);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(new Heaven());
