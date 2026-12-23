import { type CallOptions, type ChangeOptions, type Heaven, newIdempotencyKey, pages, said } from "./client.ts";
import * as contract from "./contract.ts";
import { HeavenError } from "./errors.ts";
import type { SandboxCopy } from "./sandboxes.ts";

/** A file, folder or link in a sandbox. */
export interface SandboxFileEntry extends contract.FSEntry {
  /** The absolute path. */
  path: string;
  /** What the path itself is. A link is a `symlink`, whatever it points to. */
  kind: "file" | "directory" | "symlink" | "other";
  /** In bytes. For a folder it is not the size of what is in it. */
  size: number;
}

/** One replacement in a text file. Both texts have up to 1 MiB together. */
export interface SandboxFileEdit {
  /** The text to replace. The file must hold it exactly once. */
  oldText: string;
  /** What to put in its place. `""` removes it. */
  newText: string;
  /** Change the file only if this is still the SHA-256 digest of all of it, in lowercase hex. */
  expectedSha256?: string;
}

export interface SandboxMkdirOptions extends ChangeOptions {
  /** Also make the missing folders above it, and take a folder that is already there for done. */
  parents?: boolean;
}

const DIGEST = /^[0-9a-f]{64}$/;
/** The most that one request carries. What is larger goes as a copy. */
const MAX_DIRECT = 1024 * 1024;
/** Such as `logs/`, `.` or `/`. */
const FOLDER_PATH = /(^|\/)\.{0,2}$/;

/**
 * The files of a running sandbox, as `box.fs`. A project key needs the
 * `files` permission. The two copies, and `read` and `write` of more than
 * 1 MiB, need Node.js, Deno or Bun. The rest works in every runtime.
 *
 * A relative path starts in `/work`, also the new path of `rename`. `write`
 * and the copies replace files of the same name. Nothing else here replaces
 * anything, and a file never takes the place of a folder.
 *
 * `path_not_found` means that nothing is at the path. `not_found` is about
 * the sandbox, or comes from a Heaven without these calls. A sandbox that was
 * started before Heaven had them answers `sandbox_outdated` until you stop
 * and start it.
 *
 * `outcome_unknown` means that the sandbox did not confirm a change, so it may
 * have been made. Look at the path before you make the change again. The same
 * `idempotencyKey` only gets the same answer, and a new one can make the change
 * twice.
 */
export class SandboxFs {
  readonly #client: Heaven;
  readonly #sandbox: string;

  constructor(client: Heaven, sandbox: string) {
    this.#client = client;
    this.#sandbox = sandbox;
  }

  /**
   * Read a file of any size, all of it into memory. For text, pass the result
   * to a `TextDecoder`. To keep a large file on this computer, use
   * `copyToLocal`, which needs less memory.
   *
   * A file that a program writes to meanwhile can come back in part old and
   * in part new. `copyToLocal` says so in `changed`.
   *
   * ```ts
   * const config = JSON.parse(new TextDecoder().decode(await box.fs.read("/work/app/config.json")));
   * ```
   */
  async read(path: string, options: CallOptions = {}): Promise<Uint8Array> {
    const { signal } = options;
    let refusal: HeavenError;
    try {
      return await this.#client.request<Uint8Array>({ ...contract.downloadRequest(this.#sandbox, { path }), signal });
    } catch (err) {
      // Heaven refuses a larger file in the same way as a folder, or a path with nothing there.
      if (!(err instanceof HeavenError && (err.code === "file_refused" || err.code === "too_large"))) throw err;
      refusal = err;
    }
    const found = await this.stat(path, options);
    if (found.kind === "directory" || found.kind === "other") throw new HeavenError("file_refused", `${path} is not a file. Copy a folder with copyToLocal.`);
    const { read } = await import("./folder.ts");
    const { data, changed } = await read(this.#client, this.#sandbox, found.path, signal);
    // A file that says a wrong size, as in /proc, comes cut off, and so can one that is being written.
    if (changed && data.length <= MAX_DIRECT) throw refusal;
    return data;
  }

  /**
   * Write text or bytes of any size to a file, in place of one that is there.
   * Its folder must exist. The file takes its name only once all of it has
   * arrived, and only root can then read it. Text is written as UTF-8.
   *
   * Up to 1 MiB goes in one request, and more goes as a copy. A copy takes no
   * `idempotencyKey`: with one, this throws `invalid_request` and sends
   * nothing. When the sandbox does not confirm a copy, this throws
   * `outcome_unknown`, so look at the path before you write it again.
   * A small file replaces a link of this name. A larger one is refused there
   * with `file_refused`, because a copy would write the file it leads to.
   *
   * ```ts
   * await box.fs.write("/work/app/config.json", JSON.stringify(config));
   * ```
   */
  async write(path: string, data: string | Uint8Array, options: ChangeOptions = {}): Promise<void> {
    const given = typeof data === "string" ? new TextEncoder().encode(data) : data;
    if (!ArrayBuffer.isView(given)) throw new HeavenError("invalid_request", "What to write is neither text nor a Uint8Array. Nothing was sent.", { field: "data" });
    if (FOLDER_PATH.test(path)) throw new HeavenError("invalid_request", `${JSON.stringify(path)} names a folder, not a file. Nothing was sent.`, { field: "path" });
    const bytes = new Uint8Array(given.buffer, given.byteOffset, given.byteLength);
    // The size alone decides, before anything is sent. A write that failed can have been made, so it never goes the other way as well.
    if (bytes.length > MAX_DIRECT) {
      withoutKey(options, "A write of more than 1 MiB");
      const place = await this.#place(path, options.signal);
      const { write } = await import("./folder.ts");
      return copied(write(this.#client, this.#sandbox, place, bytes, options.signal)).catch((cause: unknown) => {
        if (!(cause instanceof HeavenError && cause.outcomeUnknown)) throw cause;
        throw new HeavenError("outcome_unknown", "The sandbox did not confirm the write, so the file may have been written. Look at the path before you write it again.", { outcomeUnknown: true, cause });
      });
    }
    const all = (answer: contract.UploadResult) => answer.bytes === bytes.length;
    await this.#call<contract.UploadResult>(contract.uploadRequest(this.#sandbox, { path }, bytes), "bytes", "that it wrote all of the file", options, all);
  }

  /**
   * Copy a file or a whole folder from this computer into the sandbox, of any
   * size, like `box.upload`. `remote` is its new path, and folders that are
   * missing above it are made. Links and permissions are kept. Files of the
   * same name are replaced and others stay. Nothing changes until all of it
   * has arrived. If this throws with `outcomeUnknown`, all or part of it may
   * be in place, so look at the path before you copy it again.
   */
  async copyFromLocal(local: string, remote: string, options: CallOptions = {}): Promise<SandboxCopy> {
    withoutKey(options, "A copy");
    const { upload } = await import("./folder.ts");
    return copied(upload(this.#client, this.#sandbox, local, remote, options.signal));
  }

  /**
   * Copy a file or a whole folder out of the sandbox to this computer, of any
   * size, like `box.download`. `local` is its new path, and nothing is ever
   * written outside it. Links and permissions are kept. Files of the same
   * name are replaced and others stay. Nothing changes until all of it has
   * arrived.
   */
  async copyToLocal(remote: string, local: string, options: CallOptions = {}): Promise<SandboxCopy> {
    const { download } = await import("./folder.ts");
    return download(this.#client, this.#sandbox, remote, local, options.signal);
  }

  /** List what is directly in a folder, all of it. For a very large folder, `iterate` needs less memory. */
  list(path: string, options: CallOptions = {}): Promise<SandboxFileEntry[]> {
    return all(this.iterate(path, options));
  }

  /**
   * The same one by one. It asks for more only when it needs more, so you
   * can stop early.
   *
   * ```ts
   * for await (const { path, kind, size } of box.fs.iterate("/work")) console.log(kind, size, path);
   * ```
   */
  iterate(path: string, options: CallOptions = {}): AsyncGenerator<SandboxFileEntry, void, undefined> {
    return this.#pages((page) => contract.fsListRequest(this.#sandbox, { path, ...page }), options);
  }

  /**
   * Find everything below a folder whose path from there contains `query`. So
   * a folder that matches brings all that is in it. `query` is plain text in
   * upper and lower case as written, and `*` is only a star.
   */
  search(path: string, query: string, options: CallOptions = {}): Promise<SandboxFileEntry[]> {
    return all(this.iterateSearch(path, query, options));
  }

  /** The same one by one, like `iterate`. */
  iterateSearch(path: string, query: string, options: CallOptions = {}): AsyncGenerator<SandboxFileEntry, void, undefined> {
    return this.#pages((page) => contract.fsSearchRequest(this.#sandbox, { path, query, ...page }), options);
  }

  /** Read the kind and size of one path. Throws `path_not_found` if nothing is there. */
  async stat(path: string, options: CallOptions = {}): Promise<SandboxFileEntry> {
    const { entry } = await this.#call<contract.FSStat>(contract.fsStatRequest(this.#sandbox, { path }), "entry", "what is at the path", options);
    return entry as SandboxFileEntry;
  }

  /** Say whether something is at this path. A link counts even if it points to nothing. */
  async exists(path: string, options: CallOptions = {}): Promise<boolean> {
    return (await this.#call<contract.FSExists>(contract.fsExistsRequest(this.#sandbox, { path }), "exists", "whether something is at the path", options)).exists;
  }

  /** Make a folder. Throws `path_exists` if something is there, unless it is a folder and you set `parents`. */
  async mkdir(path: string, options: SandboxMkdirOptions = {}): Promise<void> {
    await this.#call<contract.FSChange>(contract.fsMkdirRequest(this.#sandbox, { path, parents: options.parents }), "sandbox", "which sandbox it changed", options);
  }

  /** Remove a file, a link or an empty folder. For a folder with files in it, run `rm -r` with `box.execArgv`. */
  async remove(path: string, options: ChangeOptions = {}): Promise<void> {
    await this.#call<contract.FSChange>(contract.fsRemoveRequest(this.#sandbox, { path }), "sandbox", "which sandbox it changed", options);
  }

  /** Give a file, folder or link another path. Throws `path_exists` if something is already there. */
  async rename(path: string, to: string, options: ChangeOptions = {}): Promise<void> {
    await this.#call<contract.FSChange>(contract.fsRenameRequest(this.#sandbox, { path, to }), "sandbox", "which sandbox it changed", options);
  }

  /**
   * Replace one piece of text in a file. Nothing changes unless the file
   * holds `oldText` exactly once. It has up to 1 MiB, before and after.
   * Returns the SHA-256 digest of the new content, the `expectedSha256` of a
   * next edit.
   *
   * A new file takes the old one's place, with its owner and permissions. So
   * another hard link to the old one keeps the old content.
   *
   * ```ts
   * await box.fs.edit("/work/app/config.json", { oldText: '"debug": false', newText: '"debug": true' });
   * ```
   */
  async edit(path: string, change: SandboxFileEdit, options: ChangeOptions = {}): Promise<string> {
    const { oldText, newText, expectedSha256 } = change;
    if (oldText === "") {
      throw new HeavenError("invalid_request", "oldText is empty, so it does not say what to replace. Nothing was sent.", { field: "old_text" });
    }
    const request = contract.fsEditRequest(this.#sandbox, { path, oldText, newText, expectedSha256 });
    // The next edit takes it as its expectedSha256, and an empty one would take the guard off.
    const whole = (answer: contract.FSEditResult) => typeof answer.sandbox === "string" && typeof answer.sha256 === "string" && DIGEST.test(answer.sha256);
    return (await this.#call<contract.FSEditResult>(request, "sha256", "the digest of the new content", options, whole)).sha256;
  }

  /**
   * The absolute path for a copy of one file. A copy would write through a
   * link, make missing folders and read `..` without its links. A small write
   * does none of that, so look first. The path comes from the sandbox.
   */
  async #place(path: string, signal: AbortSignal | undefined): Promise<string> {
    const look = (at: string) => this.stat(at, { signal }).catch((err: unknown) => {
      if (err instanceof HeavenError && err.code === "path_not_found") return undefined;
      throw err;
    });
    const found = await look(path);
    if (found?.kind === "file") return found.path;
    if (found) throw new HeavenError("file_refused", `${path} is ${found.kind === "symlink" ? "a link, which a write of more than 1 MiB would follow" : "not a file"}. Nothing was written.`, { field: "path" });
    const name = path.slice(path.lastIndexOf("/") + 1);
    const folder = await look(path.slice(0, -name.length) || ".");
    if (!folder) throw new HeavenError("path_not_found", `The folder of ${path} does not exist. Nothing was written.`, { field: "path" });
    return `${folder.path === "/" ? "" : folder.path}/${name}`;
  }

  async *#pages(request: (page: { cursor?: string; limit: number }) => contract.Request, options: CallOptions): AsyncGenerator<SandboxFileEntry, void, undefined> {
    for await (const page of pages(cursor => this.#call<contract.FSPage>(request({ cursor, limit: contract.MAX_PAGE }), "entries", "what is there", options))) {
      yield* page.entries as SandboxFileEntry[];
    }
  }

  /** Send it and return its answer, which must have this field and be whole. */
  async #call<T>(request: contract.Request, field: keyof T, what: string, options: ChangeOptions, whole: (answer: T) => boolean = () => true): Promise<T> {
    const key = request.idempotency === "read" ? undefined : options.idempotencyKey ?? newIdempotencyKey();
    const answer = await this.#client.request<T>({ ...request, signal: options.signal, idempotencyKey: key });
    said(whole(answer) ? answer[field] : undefined, what, key === undefined ? undefined : { key });
    return answer;
  }
}

/** A copy is known by an ID that the sandbox soon forgets, so a caller's key could not keep a later repeat from being done twice. */
function withoutKey(options: ChangeOptions, what: string): void {
  if (options.idempotencyKey === undefined) return;
  throw new HeavenError("invalid_request", `${what} takes no idempotencyKey, because it cannot be told from a repeat later. Nothing was sent.`, { field: "idempotency_key" });
}

/** The error of a copy, without the key of the one step that failed. The next try would be refused with it. */
async function copied<T>(copy: Promise<T>): Promise<T> {
  try {
    return await copy;
  } catch (err) {
    throw err instanceof HeavenError ? Object.assign(err, { idempotencyKey: undefined }) : err;
  }
}

async function all<T>(items: AsyncIterable<T>): Promise<T[]> {
  const list: T[] = [];
  for await (const item of items) list.push(item);
  return list;
}
