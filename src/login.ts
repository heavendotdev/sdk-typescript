import { HeavenError } from "./errors.ts";

type Env = Record<string, string | undefined>;
type Login = { host: string; token: string; project: string };

// No Node imports in browser builds. Load the CLI files only for a local
// project request without a configured key or explicit endpoint.
export async function projectLogin(env: Env, platform: string): Promise<Login> {
  let error = "Run hvn auth login or set HEAVEN_API_KEY.";
  try {
    const { readFile } = await import("node:fs/promises" as string);
    const { isAbsolute, join } = await import("node:path" as string);
    const dir = platform === "win32" ? env.LOCALAPPDATA : env.XDG_CONFIG_HOME || join(env.HOME, ".config");
    if (!dir || !isAbsolute(dir)) throw Error();
    const root = join(dir, "heaven");
    let host: string;
    try {
      host = (await readFile(join(root, "hvn-host"), "utf8")).trim();
    } catch (e) {
      if ((e as { code?: string }).code !== "ENOENT") throw e;
      host = (await readFile(join(root, "project-host"), "utf8")).trim();
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*(:[0-9]+)?$/.test(host) || host.includes("..")) throw Error();
    if (env.HEAVEN_DOMAIN && env.HEAVEN_DOMAIN !== host) {
      error = "HEAVEN_DOMAIN differs from your hvn login. Run hvn auth login --host HOST.";
      throw Error();
    }
    const path = join(root, "sign-in", host + ".json");
    const session = JSON.parse(await readFile(path, "utf8"));
    if (typeof session.id !== "string" || !session.id || typeof session.token !== "string"
      || !/^hcli_[A-Za-z0-9_-]+$/.test(session.token) || !(Date.parse(session.expires_at) > Date.now())) throw Error();
    error = "Run hvn project use to select a project.";
    const { session: id, project } = JSON.parse(await readFile(path + ".project", "utf8"));
    if (id !== session.id || typeof project !== "string" || !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(project)) throw Error();
    if (env.HEAVEN_PROJECT_ID && env.HEAVEN_PROJECT_ID !== project) {
      error = "HEAVEN_PROJECT_ID differs from the project selected with hvn project use.";
      throw Error();
    }
    return { host, token: session.token, project };
  } catch {
    throw new HeavenError("invalid_request", error);
  }
}
