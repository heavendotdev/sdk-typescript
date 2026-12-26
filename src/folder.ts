// Copies a file or folder as one gzip-compressed tar stream, in the same form
// as the hvn CLI and the sandbox. It keeps links, permissions and times.
//
// Whatever a stream or the links in the local folder say, nothing is written
// outside the folder that the caller named. A stream is read to its end and
// checked before anything changes. Every parent in it is a folder of its own,
// links are written last, and no link in the local folder is followed.
import { type Heaven, RECONNECT_MS, fromBase64, newIdempotencyKey } from "./client.ts";
import * as contract from "./contract.ts";
import { HeavenError } from "./errors.ts";
import type { SandboxCopy } from "./sandboxes.ts";

// The build has no Node types, so that nothing else in the SDK can come to
// depend on Node. The type check has them.
// @ts-ignore
import type * as Crypto from "node:crypto";
// @ts-ignore
import type * as Files from "node:fs";
// @ts-ignore
import type * as Path from "node:path";
// @ts-ignore
import type * as Streams from "node:stream";
// @ts-ignore
import type * as Zlib from "node:zlib";

interface Node {
  fs: typeof Files.promises;
  constants: typeof Files.constants;
  createReadStream: typeof Files.createReadStream;
  path: typeof Path;
  stream: typeof Streams;
  zlib: typeof Zlib;
  crypto: typeof Crypto;
  windows: boolean;
}

/** Every chunk of a stream but the last has this size. */
const CHUNK = 512 * 1024;
/** How many chunks are on their way at once. */
const AT_ONCE = 4;
/** How far past the first gap the sandbox takes a chunk of an upload. It refuses one further on until the late one is there. */
const AHEAD = 16 * CHUNK;
/** Files up to this size are read before they are sent, so one that changes meanwhile is read again. */
const SMALL_FILE = 1024 * 1024;
const BLOCK = 512;

async function node(): Promise<Node> {
  try {
    const [fs, path, stream, zlib, crypto] = await Promise.all([
      import("node:fs" as string), import("node:path" as string), import("node:stream" as string),
      import("node:zlib" as string), import("node:crypto" as string),
    ]);
    return { fs: fs.promises, constants: fs.constants, createReadStream: fs.createReadStream, path, stream, zlib, crypto, windows: path.sep === "\\" };
  } catch (cause) {
    throw new HeavenError("invalid_request", "A copy, also of a file of more than 1 MiB, needs Node.js, Deno or Bun. Here, read and write files of up to 1 MiB.", { cause });
  }
}

function refuse(name: string, why: string): HeavenError {
  return new HeavenError("file_refused", `${name} ${why}.`);
}

/** A stream that cannot be unzipped, as an error of the SDK. Any other error stays as it is. */
function damaged(err: unknown): unknown {
  const { code } = (err ?? {}) as { code?: unknown };
  return typeof code === "string" && code.startsWith("Z_") ? new HeavenError("file_refused", "The copy is damaged.", { cause: err }) : err;
}

/**
 * The error of an upload whose files may be in place. The copy has no key,
 * and by the next one another program can have changed them.
 */
function unconfirmed(err: HeavenError): HeavenError {
  const why = err.code === "no_answer" ? "The sandbox did not confirm the copy." : err.message;
  return new HeavenError(err.code, `${why} All or part of the copy may be in place, so look at the path before you copy it again.`, { ...err, outcomeUnknown: true, idempotencyKey: undefined, cause: err });
}

const BAD_NAME = "has a name that this copy cannot carry";
const NOT_EMPTY = "is a folder with files in it, where the copy has a file or a link";
const MOVED = "was replaced by another program during the copy";

function missing(err: unknown): undefined {
  const { code } = err as { code?: string };
  if (code === "ENOENT" || code === "ENOTDIR") return undefined;
  throw err;
}

// ---- The tar stream

type Kind = "file" | "folder" | "link";

interface Entry {
  /** Relative to the copied folder, with slashes. The folder or file itself is `.`. */
  name: string;
  kind: Kind;
  mode: number;
  /** In seconds. */
  mtime: number;
  size: number;
  /** Where a link leads. */
  target: string;
}

const TYPES: Record<string, Kind> = { "0": "file", "\0": "file", "5": "folder", "2": "link" };
const USTAR = "ustar\u000000";

/** The header of one entry. Its exact name, time and size go into a PAX record before it. */
export function header(entry: Entry): Uint8Array {
  const text = new TextEncoder();
  let records = "";
  const record = (key: string, value: string) => {
    const rest = ` ${key}=${value}\n`;
    const size = text.encode(rest).length;
    let total = size + String(size).length;
    if (size + String(total).length !== total) total = size + String(total).length;
    records += total + rest;
  };
  const plain = (value: string) => value.length <= 100 && /^[\x20-\x7e]*$/.test(value);
  record("mtime", entry.mtime.toFixed(6));
  if (!plain(entry.name)) record("path", entry.name);
  if (!plain(entry.target)) record("linkpath", entry.target);
  if (entry.size >= 8 ** 11) record("size", String(entry.size));

  const block = (name: string, type: string, size: number, target = "") => {
    const b = new Uint8Array(BLOCK);
    const put = (at: number, value: string) => b.set(text.encode(value), at);
    const octal = (at: number, width: number, value: number) => put(at, Math.max(0, Math.floor(value)).toString(8).padStart(width - 1, "0").slice(1 - width));
    if (plain(name)) put(0, name);
    octal(100, 8, entry.mode);
    octal(108, 8, 0);
    octal(116, 8, 0);
    octal(124, 12, size);
    octal(136, 12, entry.mtime);
    put(148, "        ");
    put(156, type);
    if (plain(target)) put(157, target);
    put(257, USTAR);
    octal(148, 7, b.reduce((sum, byte) => sum + byte, 0));
    b[154] = 0;
    return b;
  };
  const pax = text.encode(records);
  const type = entry.kind === "file" ? "0" : entry.kind === "folder" ? "5" : "2";
  const out = new Uint8Array(2 * BLOCK + padded(pax.length));
  out.set(block("PaxHeaders", "x", pax.length));
  out.set(pax, BLOCK);
  out.set(block(entry.name, type, entry.size, entry.target), BLOCK + padded(pax.length));
  return out;
}

function padded(size: number): number {
  return Math.ceil(size / BLOCK) * BLOCK;
}

/** Reads a stream in pieces of the size that is asked for. */
class Reader {
  readonly #source: AsyncIterator<Uint8Array>;
  #rest: Uint8Array = new Uint8Array(0);

  constructor(source: AsyncIterable<Uint8Array>) {
    this.#source = source[Symbol.asyncIterator]();
  }

  /** Up to `max` bytes. */
  async some(max: number): Promise<Uint8Array> {
    while (this.#rest.length === 0) {
      const next = await this.#source.next();
      if (next.done) throw refuse("The copy", "ended early");
      this.#rest = next.value;
    }
    const out = this.#rest.subarray(0, max);
    this.#rest = this.#rest.subarray(out.length);
    return out;
  }

  async exactly(size: number): Promise<Uint8Array> {
    const out = new Uint8Array(size);
    for (let at = 0; at < size;) {
      const part = await this.some(size - at);
      out.set(part, at);
      at += part.length;
    }
    return out;
  }
}

/** The entries of a tar stream. Read the content of a file before you ask for the next entry, or it is skipped. */
async function* entries(source: AsyncIterable<Uint8Array>): AsyncGenerator<Entry & { content: AsyncIterable<Uint8Array> }> {
  const reader = new Reader(source);
  const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let pax: Record<string, string> = {};
  for (;;) {
    const block = await reader.exactly(BLOCK);
    if (block.every(byte => byte === 0)) return;
    const field = (at: number, size: number) => {
      const end = block.subarray(at, at + size).indexOf(0);
      return block.subarray(at, end < 0 ? at + size : at + end);
    };
    const number = (at: number, size: number) => parseInt(new TextDecoder().decode(field(at, size)).trim() || "0", 8);
    const sum = block.reduce((total, byte, at) => total + (at >= 148 && at < 156 ? 32 : byte), 0);
    if (sum !== number(148, 8)) throw refuse("The copy", "is damaged");
    const text = (key: string, raw: Uint8Array) => {
      if (pax[key] !== undefined) return pax[key];
      try {
        return strict.decode(raw);
      } catch {
        throw refuse(new TextDecoder().decode(raw), BAD_NAME);
      }
    };
    const type = String.fromCharCode(block[156]!);
    let size = number(124, 12);
    if (type === "x") {
      if (!(size <= 1024 * 1024)) throw refuse("The copy", "is damaged");
      pax = records((await reader.exactly(padded(size))).subarray(0, size), strict);
      continue;
    }
    if (pax.size !== undefined) size = Number(pax.size);
    // A USTAR name too long for its field begins in the prefix field, as Go
    // writes one without PAX records. A GNU header keeps times there.
    const prefix = new TextDecoder().decode(block.subarray(257, 265)) === USTAR ? field(345, 155) : block.subarray(0, 0);
    const full = prefix.length ? new Uint8Array([...prefix, 0x2f, ...field(0, 100)]) : field(0, 100);
    const name = text("path", full).replace(/(?<=.)\/$/, "");
    const kind = TYPES[type];
    if (!kind || !Number.isSafeInteger(size) || size < 0 || (kind !== "file" && size !== 0)) throw refuse(name, "is not valid in a folder copy");
    let left = size;
    const content = {
      async *[Symbol.asyncIterator]() {
        while (left > 0) {
          const part = await reader.some(left);
          left -= part.length;
          yield part;
        }
      },
    };
    yield {
      name, kind, mode: number(100, 8) & 0o777, mtime: Number(pax.mtime ?? number(136, 12)), size,
      target: kind === "link" ? text("linkpath", field(157, 100)) : "", content,
    };
    for await (const _ of content);
    await reader.exactly(padded(size) - size);
    pax = {};
  }
}

function records(raw: Uint8Array, strict: TextDecoder): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (let at = 0; at < raw.length;) {
    const space = raw.indexOf(32, at);
    const size = parseInt(new TextDecoder().decode(raw.subarray(at, space)), 10);
    const equals = raw.indexOf(61, space);
    if (space < 0 || equals < 0 || !(size > equals - at) || at + size > raw.length) throw refuse("The copy", "is damaged");
    const key = new TextDecoder().decode(raw.subarray(space + 1, equals));
    const value = raw.subarray(equals + 1, at + size - 1);
    try {
      out[key] = strict.decode(value);
    } catch {
      if (key === "path" || key === "linkpath") throw refuse(new TextDecoder().decode(value), BAD_NAME);
    }
    at += size;
  }
  return out;
}

/** Windows gives some names another meaning, such as `con`, `a:b` or a dot at the end. */
const WINDOWS_NAME = /[\\:<>"|?*\x00-\x1f]|[. ]$|^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[0-9\u00b9\u00b2\u00b3])\s*(\.|$)/i;

/** What a stream may say, whoever made it: each name once, and only below a folder of the same stream. */
class Names {
  readonly #kinds = new Map<string, Kind>();
  readonly #windows: boolean;

  constructor(windows: boolean) {
    this.#windows = windows;
  }

  add({ name, kind, target, mtime }: Entry): void {
    const first = this.#kinds.size === 0;
    const parts = name.split("/");
    const parent = parts.slice(0, -1).join("/") || ".";
    const fits = first ? name === "." && kind !== "link" : name !== "." && !this.#kinds.has(name) && this.#kinds.get(parent) === "folder";
    if (!fits || !(Math.abs(mtime) < 2 ** 40) || (kind === "link" && !target)) throw refuse(name, "is not valid in a folder copy");
    if (!first && parts.some(part => part === "" || part === "." || part === ".." || part.includes("\0") || (this.#windows && WINDOWS_NAME.test(part)))) {
      throw refuse(name, BAD_NAME);
    }
    this.#kinds.set(name, kind);
  }
}

// ---- Reading a local file or folder

/** The tar stream of `source`. It never follows a link inside the folder. */
async function* pack({ fs, constants, path, windows }: Node, source: string, report: SandboxCopy): AsyncGenerator<Uint8Array> {
  type Stats = Files.Stats;
  const entry = (name: string, kind: Kind, stats: Stats, size = 0, target = ""): Uint8Array =>
    header({ name, kind, mode: Number(stats.mode) & (windows ? 0o755 : 0o777), mtime: stats.mtimeMs / 1000, size, target });

  async function* file(name: string, at: string, listed: Stats): AsyncGenerator<Uint8Array> {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const handle = await fs.open(at, name === "." ? constants.O_RDONLY : flags).catch((err: { code?: string }) => {
      if (err.code !== "ELOOP") return missing(err);
      report.changed.push(name); // a link took its place
      return undefined;
    });
    if (!handle) return;
    try {
      let stats = await handle.stat();
      if (name !== "." && stats.ino !== listed.ino) {
        const now = await fs.lstat(at).catch(missing);
        if (!now?.isFile() || now.ino !== stats.ino) {
          report.changed.push(name);
          return;
        }
      }
      const settled = async () => {
        const now = await handle.stat();
        const same = now.size === stats.size && now.mtimeMs === stats.mtimeMs;
        stats = now;
        return same;
      };
      const read = async (buffer: Uint8Array, position: number) => {
        let size = 0;
        while (size < buffer.length) {
          const { bytesRead } = await handle.read(buffer, size, buffer.length - size, position + size);
          if (bytesRead === 0) break;
          size += bytesRead;
        }
        return buffer.subarray(0, size);
      };
      let same = true;
      if (stats.size <= SMALL_FILE) {
        let data: Uint8Array = new Uint8Array(0);
        for (let attempt = 0; attempt < 3; attempt++) {
          const size = stats.size;
          data = await read(new Uint8Array(size + 1), 0);
          same = await settled() && data.length === size;
          if (same) break;
        }
        yield entry(name, "file", stats, data.length);
        yield data;
        yield new Uint8Array(padded(data.length) - data.length);
      } else {
        const { size } = stats;
        yield entry(name, "file", stats, size);
        for (let at = 0; at < size;) {
          const part = await read(new Uint8Array(Math.min(256 * 1024, size - at)), at);
          if (part.length === 0) throw refuse(name, "became shorter while it was read. Copy it again once nothing writes to it");
          at += part.length;
          yield part;
        }
        yield new Uint8Array(padded(size) - size);
        same = await settled();
      }
      report.files++;
      if (!same) report.changed.push(name);
    } finally {
      await handle.close();
    }
  }

  async function* folder(name: string, at: string, stats: Stats): AsyncGenerator<Uint8Array> {
    yield entry(name, "folder", stats);
    for (const base of ((await fs.readdir(at).catch(missing)) ?? []).sort()) {
      const child = name === "." ? base : `${name}/${base}`;
      // A name that is not UTF-8 arrives with a replacement character, and leads nowhere.
      if (base.includes("\ufffd") || (windows && WINDOWS_NAME.test(base))) throw refuse(child, BAD_NAME);
      const below = path.join(at, base);
      const stats = await fs.lstat(below).catch(missing);
      if (!stats) continue; // it went away
      if (stats.isDirectory()) yield* folder(child, below, stats);
      else if (stats.isFile()) yield* file(child, below, stats);
      else if (stats.isSymbolicLink()) {
        const target = await fs.readlink(below).catch(missing);
        if (target === undefined) continue;
        report.files++;
        yield entry(child, "link", stats, 0, target);
      } else report.skipped.push(child);
    }
  }

  const stats = await fs.stat(source);
  if (stats.isDirectory()) yield* folder(".", source, stats);
  else if (stats.isFile()) yield* file(".", source, stats);
  else throw refuse(source, "is not a file or a folder");
  yield new Uint8Array(2 * BLOCK);
}

// ---- Writing a local file or folder

/** Read the whole stream, with its number of files, and compare it with what is at `target`, so that a copy which cannot work changes nothing. */
async function check({ fs, path, windows }: Node, source: AsyncIterable<Uint8Array>, target: string, files: number): Promise<void> {
  const names = new Names(windows);
  const real = new Set<string>(); // folders of the stream that are there already
  for await (const entry of entries(source)) {
    const { name, kind } = entry;
    names.add(entry);
    if (kind !== "folder") files--;
    if (name === ".") {
      const stats = await fs.stat(target).catch(missing);
      if (stats && !(kind === "folder" ? stats.isDirectory() : stats.isFile())) throw refuse(target, `is not a ${kind}`);
      if (stats && kind === "folder") real.add(".");
      continue;
    }
    if (!real.has(path.posix.dirname(name))) continue;
    const at = path.join(target, name);
    if (!(await fs.lstat(at).catch(missing))?.isDirectory()) continue;
    if (kind === "folder") real.add(name);
    else if ((await fs.readdir(at)).length) throw refuse(name, NOT_EMPTY);
  }
  if (files !== 0) throw refuse("The copy", "is not complete");
}

/** Write a stream that `check` has accepted. Each file takes its name only once it is complete. */
async function unpack({ fs, path, crypto, windows }: Node, source: AsyncIterable<Uint8Array>, target: string, report: SandboxCopy): Promise<void> {
  const names = new Names(windows);
  const folders: Entry[] = [], links: Entry[] = [];
  // The folders of this copy, by their identity on the disk. Node has no call
  // that opens a file below an open folder. So before and after something is
  // made in a folder, its path must still lead to that same folder.
  const known = new Map<string, string | undefined>();
  let root = target;
  const at = (name: string) => path.join(root, name);
  const parent = (name: string) => path.posix.dirname(name);
  const identity = async (file: string) => {
    const stats = await fs.lstat(file, { bigint: true }).catch(missing);
    return stats?.isDirectory() ? `${stats.dev} ${stats.ino}` : undefined;
  };
  const still = async (name: string) => {
    const now = await identity(at(name));
    if (!now || now !== known.get(name)) throw refuse(at(name), MOVED);
  };
  const temporary = (name: string) => path.join(at(parent(name)), ".heaven-" + crypto.randomUUID());

  // The names that were written, by what they have in common, and the names that were left out.
  const written = new Map<string, string[]>(), left = new Set<string>();
  /**
   * Whether an earlier name of the stream has the place of this one. macOS and
   * Windows give README and readme one place, and macOS both ways to write an
   * accent. The disk decides about names that are alike.
   */
  const taken = async (name: string) => {
    const alike = name.normalize("NFD").toLowerCase().toUpperCase().normalize("NFD");
    const earlier = written.get(alike) ?? [];
    const found = earlier.length ? await fs.lstat(at(name), { bigint: true }).catch(missing) : undefined;
    for (const other of found ? earlier : []) {
      const there = await fs.lstat(at(other), { bigint: true }).catch(missing);
      if (there && there.dev === found!.dev && there.ino === found!.ino) return true;
    }
    written.set(alike, [...earlier, name]);
    return false;
  };
  /** Write nothing under this name. What is below a folder that is left goes with it and is not named. */
  const leave = (name: string) => {
    if (!left.has(parent(name))) report.skipped.push(name);
    left.add(name);
  };

  /** Give a file or folder its mode and time. */
  const dress = async (made: string, { mode, mtime }: Entry) => {
    await fs.chmod(made, mode);
    const when = mtime < 0 ? new Date(mtime * 1000) : mtime; // Node takes a negative number for now
    await fs.utimes(made, when, when);
  };
  /** Put a finished file or link in its place. */
  const place = async (made: string, name: string) => {
    if ((await fs.lstat(at(name)).catch(missing))?.isDirectory()) {
      await fs.rmdir(at(name)).catch(() => { throw refuse(name, NOT_EMPTY); }); // only an empty one goes
    }
    await fs.rename(made, at(name));
  };
  const file = async (entry: Entry & { content: AsyncIterable<Uint8Array> }) => {
    const made = temporary(entry.name);
    await still(parent(entry.name));
    const handle = await fs.open(made, "wx", 0o600);
    try {
      try {
        const { ino } = await handle.stat({ bigint: true });
        if ((await fs.lstat(made, { bigint: true }).catch(missing))?.ino !== ino) throw refuse(at(entry.name), MOVED);
        await still(parent(entry.name));
        for await (const part of entry.content) await handle.writeFile(part);
      } finally {
        await handle.close();
      }
      await dress(made, entry);
      await still(parent(entry.name));
      await place(made, entry.name);
    } catch (err) {
      await fs.rm(made, { force: true }).catch(() => {});
      throw err;
    }
    report.files++;
  };

  for await (const entry of entries(source)) {
    const { name, kind } = entry;
    names.add(entry);
    if (name === "." && kind === "file") {
      // The name can be a link to the file, as for any other program.
      const real = (await fs.realpath(target).catch(missing)) ?? target;
      root = path.dirname(real);
      known.set(".", await identity(root));
      await file({ ...entry, name: path.basename(real) });
    } else if (name === ".") {
      const made = !(await fs.stat(target).catch(missing));
      if (made) await fs.mkdir(target, 0o700);
      root = await fs.realpath(target);
      known.set(".", await identity(root));
      if (made) folders.push(entry);
    } else if (left.has(parent(name)) || (kind !== "link" && await taken(name) && !(kind === "folder" && await identity(at(name))))) {
      leave(name); // but two folders become one
    } else if (kind === "folder") {
      await still(parent(name));
      let stats = await fs.lstat(at(name)).catch(missing);
      if (stats && !stats.isDirectory()) {
        await fs.unlink(at(name));
        stats = undefined;
      }
      if (!stats) await fs.mkdir(at(name), 0o700);
      else if ((stats.mode & 0o700) !== 0o700) await fs.chmod(at(name), stats.mode | 0o700);
      known.set(name, await identity(at(name)));
      folders.push(entry);
    } else if (kind === "link") {
      links.push(entry);
    } else {
      await file(entry);
    }
  }
  // Links come last, so nothing in the stream is ever written through one.
  for (const { name, target: link } of links) {
    if (await taken(name)) {
      leave(name);
      continue;
    }
    const made = temporary(name);
    await still(parent(name));
    try {
      await fs.symlink(link, made);
    } catch (err) {
      if (!windows) throw err;
      report.skipped.push(name); // Windows lets few accounts make one
      continue;
    }
    try {
      await still(parent(name));
      await place(made, name);
    } catch (err) {
      await fs.rm(made, { force: true }).catch(() => {});
      throw err;
    }
    report.files++;
  }
  // Folders get their own mode and time after everything inside them.
  for (const entry of folders.reverse()) {
    await still(entry.name);
    await dress(at(entry.name), entry);
  }
}

// ---- The copy

/** One copy, which the sandbox knows by its ID. It knows a repeated step by its offset, so a lost answer does no harm. */
class Copy {
  readonly #client: Heaven;
  readonly #sandbox: string;
  readonly #transfer: { id: string; direction: "pack" | "unpack"; path: string };
  readonly #stop = new AbortController();
  readonly #signal: AbortSignal;
  #run?: string;
  /** The sandbox has ended the copy, so there is nothing to drop. */
  #ended = false;

  constructor(client: Heaven, sandbox: string, direction: "pack" | "unpack", remote: string, caller: AbortSignal | undefined) {
    this.#client = client;
    this.#sandbox = sandbox;
    this.#transfer = { id: newIdempotencyKey(), direction, path: remote };
    this.#signal = caller ? AbortSignal.any([caller, this.#stop.signal]) : this.#stop.signal;
  }

  /** An answer that is still `growing` has more to come, or its commit has not finished: ask again. */
  async #step(step: string, fields: Partial<contract.TransferStep> = {}, data?: Uint8Array, signal = this.#signal): Promise<contract.TransferResult> {
    const reply = await this.#client.request<contract.TransferResult>({
      ...contract.transferRequest(this.#sandbox, { transfer: { ...this.#transfer, step, ...fields }, run: this.#run, data }),
      // Only the commit of an upload changes what is at the path.
      idempotency: this.#transfer.direction === "unpack" && step === "commit" ? "fields" : "read",
      signal, reconnectMs: this.#run ? RECONNECT_MS : 0,
    });
    this.#run = reply.run;
    return reply;
  }

  async start(): Promise<void> {
    await this.#step("start");
  }

  async send(offset: number, data: Uint8Array): Promise<void> {
    await this.#step("chunk", { offset }, data);
  }

  async receive(offset: number): Promise<{ data: Uint8Array; more: boolean }> {
    for (;;) {
      const { data, growing = false } = await this.#step("chunk", { offset });
      // Nothing yet means that the sandbox still reads its files.
      if (data || !growing) return { data: fromBase64(data ?? ""), more: growing };
    }
  }

  /** Have the sandbox check the stream and, for an upload, put it in place. */
  async commit(digest: string): Promise<contract.TransferResult> {
    // Once an answer says that it is at work, no later refusal means that nothing was changed.
    let placing = false;
    try {
      for (;;) {
        const reply = await this.#step("commit", { digest });
        if (!reply.growing) {
          this.#ended = true;
          return reply;
        }
        placing = this.#transfer.direction === "unpack";
      }
    } catch (err) {
      throw err instanceof HeavenError && (placing || err.outcomeUnknown) ? unconfirmed(err) : err;
    }
  }

  /** End what is under way, and let the sandbox forget the copy. */
  async abort(): Promise<void> {
    this.#stop.abort();
    if (this.#run && !this.#ended) await this.#step("abort", {}, undefined, AbortSignal.timeout(5000)).catch(() => {});
  }
}

export async function upload(client: Heaven, sandbox: string, local: string, remote: string, signal?: AbortSignal): Promise<SandboxCopy> {
  const system = await node();
  await system.fs.stat(local);
  const report: SandboxCopy = { files: 0, skipped: [], changed: [] };
  return send(system, new Copy(client, sandbox, "unpack", remote, signal), pack(system, local, report), report);
}

/** Write one file from memory. Nothing of it is written on this computer. */
export async function write(client: Heaven, sandbox: string, remote: string, data: Uint8Array, signal?: AbortSignal): Promise<void> {
  const system = await node();
  await send(system, new Copy(client, sandbox, "unpack", remote, signal), single(data), { files: 1, skipped: [], changed: [] });
}

/** The tar stream of one file, which gets the permissions that a direct write gives it. */
async function* single(data: Uint8Array): AsyncGenerator<Uint8Array> {
  yield header({ name: ".", kind: "file", mode: 0o600, mtime: Date.now() / 1000, size: data.length, target: "" });
  for (let at = 0; at < data.length; at += CHUNK) yield data.subarray(at, at + CHUNK);
  yield new Uint8Array(padded(data.length) - data.length + 2 * BLOCK);
}

/** Send a tar stream and put it in place. `report` has the number of its files once it has ended. */
async function send(system: Node, copy: Copy, tar: AsyncIterable<Uint8Array>, report: SandboxCopy): Promise<SandboxCopy> {
  try {
    await copy.start();
    const hash = system.crypto.createHash("sha256");
    const gzip = system.zlib.createGzip({ level: 1 });
    system.stream.pipeline(system.stream.Readable.from(tar), gzip, () => {});
    const sending = new Map<number, Promise<void>>(); // by offset, oldest first
    let failed: { err: unknown } | undefined;
    let offset = 0;
    for await (const chunk of chunks(gzip)) {
      hash.update(chunk);
      const waits = () => sending.size >= AT_ONCE || offset - (sending.keys().next().value ?? offset) > AHEAD;
      while (waits() && !failed) await Promise.race(sending.values());
      if (failed) break;
      const at = offset;
      sending.set(at, copy.send(at, chunk).catch((err: unknown) => { failed ??= { err }; }).finally(() => sending.delete(at)));
      offset += chunk.length;
    }
    if (!failed) await Promise.all(sending.values());
    if (failed) throw failed.err;
    const { files = 0 } = await copy.commit(hash.digest("hex"));
    if (files !== report.files) throw refuse("The copy", `is not complete: the sandbox wrote ${files} of ${report.files} files`);
    return report;
  } catch (err) {
    await copy.abort();
    throw err;
  }
}

async function* chunks(source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  let chunk = new Uint8Array(CHUNK), size = 0;
  for await (let part of source) {
    while (part.length) {
      const taken = part.subarray(0, CHUNK - size);
      chunk.set(taken, size);
      size += taken.length;
      part = part.subarray(taken.length);
      if (size === CHUNK) {
        yield chunk;
        chunk = new Uint8Array(CHUNK);
        size = 0;
      }
    }
  }
  if (size) yield chunk.subarray(0, size);
}

/** The stream of a copy out of the sandbox, in order, and into the hash. */
async function* received(copy: Copy, hash: Crypto.Hash): AsyncGenerator<Uint8Array> {
  const asked: Promise<{ data: Uint8Array; more: boolean }>[] = [];
  for (let next = 0, more = true; more;) {
    for (; asked.length < AT_ONCE; next += CHUNK) {
      const answer = copy.receive(next);
      answer.catch(() => {});
      asked.push(answer);
    }
    const answer = await asked.shift()!;
    more = answer.more;
    hash.update(answer.data);
    if (answer.data.length) yield answer.data;
  }
  await Promise.allSettled(asked); // past the end
}

/**
 * Read one file into memory. Nothing of it is written on this computer, and it
 * is only returned once its digest was checked. When it `changed` meanwhile,
 * the end can be missing.
 */
export async function read(client: Heaven, sandbox: string, remote: string, signal?: AbortSignal): Promise<{ data: Uint8Array; changed: boolean }> {
  const system = await node();
  const copy = new Copy(client, sandbox, "pack", remote, signal);
  const hash = system.crypto.createHash("sha256");
  const unzip = system.zlib.createGunzip();
  try {
    await copy.start();
    system.stream.pipeline(system.stream.Readable.from(received(copy, hash)), unzip, () => {});
    const plain: AsyncIterator<Uint8Array> = unzip[Symbol.asyncIterator]();
    let data: Uint8Array | undefined;
    for await (const { kind, size, content } of entries({ [Symbol.asyncIterator]: () => plain })) {
      // Only here does a link show that it leads to a folder.
      if (data || kind !== "file") throw refuse(remote, "is not a file. Copy a folder with copyToLocal");
      data = room(remote, size);
      let at = 0;
      for await (const part of content) {
        data.set(part, at);
        at += part.length;
      }
    }
    while (!(await plain.next()).done); // The digest is of the whole stream.
    const { files, changed = [] } = await copy.commit(hash.digest("hex"));
    if (!data || files !== 1) throw refuse("The copy", "is not complete");
    return { data, changed: changed.length > 0 };
  } catch (err) {
    await copy.abort();
    throw damaged(err);
  } finally {
    unzip.destroy();
  }
}

/** The size is what the sandbox says. Memory that nothing is written to costs nothing, so a wrong one does no harm. */
function room(name: string, size: number): Uint8Array {
  try {
    return new Uint8Array(size);
  } catch (cause) {
    throw new HeavenError("too_large", `${name} is too large to read into memory. Copy it with copyToLocal.`, { cause });
  }
}

export async function download(client: Heaven, sandbox: string, remote: string, local: string, signal?: AbortSignal): Promise<SandboxCopy> {
  const system = await node();
  const { fs, path: names } = system;
  const target = names.resolve(local);
  const report: SandboxCopy = { files: 0, skipped: [], changed: [] };
  const copy = new Copy(client, sandbox, "pack", remote, signal);
  // The whole stream waits beside the target, so a copy that fails changes nothing.
  const staged = names.join(names.dirname(target), `.heaven-${newIdempotencyKey()}.part`);
  try {
    await copy.start();
    await fs.mkdir(names.dirname(target), { recursive: true });
    const hash = system.crypto.createHash("sha256");
    const part = await fs.open(staged, "wx", 0o600);
    try {
      for await (const data of received(copy, hash)) await part.writeFile(data);
    } finally {
      await part.close();
    }
    const { files = 0, skipped = [], changed = [] } = await copy.commit(hash.digest("hex"));
    const stream = () => {
      const unzip = system.zlib.createGunzip();
      system.stream.pipeline(system.createReadStream(staged), unzip, () => {});
      return unzip;
    };
    await check(system, stream(), target, files);
    signal?.throwIfAborted();
    await unpack(system, stream(), target, report);
    report.skipped.push(...skipped);
    report.changed.push(...changed);
    return report;
  } catch (err) {
    await copy.abort();
    throw damaged(err);
  } finally {
    await fs.rm(staged, { force: true });
  }
}
