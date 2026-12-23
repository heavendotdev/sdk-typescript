import { type CallOptions, type Heaven, RECONNECT_MS, sleep } from "./client.ts";
import * as contract from "./contract.ts";
import { HeavenError } from "./errors.ts";

/** How far the standard input of a command is. */
export interface SandboxInput {
  /**
   * How many bytes the command is known to have taken in all. Once `closed`
   * is true Heaven no longer says how many, so the command can have more.
   */
  offset: number;
  /** The command takes no more: you closed its input, it closed it itself, or it ended. */
  closed: boolean;
}

export interface SandboxInputOptions extends CallOptions {
  /**
   * Where in the whole input this is, in bytes. For `writeStdin` it is where
   * the data begins, and for `closeStdin` how long the whole input is. With
   * it you say that the input before it, and what the command has after it,
   * is the same that you are sending. What the command has is skipped.
   */
  offset?: number;
}

/** How long to rest when the command took nothing and Heaven said so at once. */
const REST_MS = 250;
const MAX_REST_MS = 5000;
const NOTHING = new Uint8Array(0);

/** What all handles of a command share, so that their requests take turns and none hides what became of another. */
export class InputChannel {
  readonly job: string;
  /** How much the command had when Heaven last said so. An answer that its input is closed does not say. */
  has: number | undefined;
  closed = false;
  /** Where a write began that is not known to have arrived. Only a write or a close with an offset settles it. */
  unsettled: number | undefined;
  readonly #client: Heaven;
  readonly #sandbox: string;
  #turn: Promise<void> = Promise.resolve();

  constructor(client: Heaven, sandbox: string, job: string) {
    this.#client = client;
    this.#sandbox = sandbox;
    this.job = job;
  }

  /** Run after everything that was asked for before. An abort gives up the place at once and sends nothing. */
  queue<T>(run: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    const before = this.#turn;
    const mine = unlessAborted(before, signal).then(run);
    this.#turn = before.then(() => mine).then(() => {}, () => {});
    return mine;
  }

  /**
   * One request. Sent again after a lost answer, it is the same request, and
   * gives the command nothing twice. An ended command answers with the
   * offset of the request, whatever it had, so that one is not kept.
   */
  async send(offset: number, data: Uint8Array, end: boolean, signal: AbortSignal | undefined): Promise<void> {
    const asks = data.length === 0 && !end;
    let reply: contract.InputResult;
    try {
      reply = await this.#client.request({
        ...contract.inputRequest(this.#sandbox, this.job, { offset, data, end }), idempotency: asks ? "read" : "fields", signal, reconnectMs: RECONNECT_MS,
      });
    } catch (err) {
      throw err instanceof HeavenError ? new HeavenError(err.code, err.message, { ...err, job: this.job, cause: err }) : err;
    }
    if (reply.closed === true) {
      this.closed = true;
    } else if (reply.closed === false && Number.isSafeInteger(reply.offset) && reply.offset >= 0) {
      this.has = reply.offset;
    } else {
      throw new HeavenError("no_answer", `Heaven's answer does not say how much input command ${this.job} has.`, { job: this.job, outcomeUnknown: !asks || undefined });
    }
  }

  /** Ask how much the command has. It also says that this program is still there. */
  ask(signal: AbortSignal | undefined): Promise<void> {
    return this.send(0, NOTHING, false, signal);
  }

  state(): SandboxInput {
    return { offset: this.has ?? 0, closed: this.closed };
  }
}

/** The input of a command as one handle writes it. The handles that come from it, such as the chunks of a stream, write on where it is. */
export class JobInput {
  readonly #open: () => InputChannel;
  #channel: InputChannel | undefined;
  /** Where the next data goes. Undefined while another program can have written before. */
  #position: number | undefined;
  /** What the command has before this came from here, or the caller said that it is the same. */
  #own = 0;

  /** `fresh` is for a command that this call has started, which has no input yet. */
  constructor(open: () => InputChannel, fresh = false) {
    this.#open = open;
    if (fresh) this.#position = this.#shared().has = 0;
  }

  #shared(): InputChannel {
    return this.#channel ??= this.#open();
  }

  /** Read how far it is. This settles nothing. */
  async status(signal: AbortSignal | undefined): Promise<SandboxInput> {
    const channel = this.#shared();
    return channel.queue(async () => {
      if (!channel.closed) await channel.ask(signal);
      return channel.state();
    }, signal);
  }

  async write(data: string | Uint8Array, offset: number | undefined, signal: AbortSignal | undefined): Promise<SandboxInput> {
    checkOffset(offset);
    // A copy, because the caller can change its buffer before the turn comes.
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
    return bytes.length === 0 ? this.status(signal) : this.#shared().queue(() => this.#write(bytes, offset, signal), signal);
  }

  async #write(data: Uint8Array, offset: number | undefined, signal: AbortSignal | undefined): Promise<SandboxInput> {
    const channel = this.#shared();
    const start = offset ?? await this.#next(signal);
    const end = start + data.length;
    const { unsettled } = channel;
    const own = this.#own;
    channel.unsettled = start;
    try {
      // What is known to have arrived needs no open input.
      let at = channel.closed && end <= (channel.has ?? 0) ? end : start;
      for (let first = true; at < end; first = false) {
        if (channel.closed) throw closed(channel, start);
        const part = data.subarray(at - start, at - start + contract.MAX_INPUT_BYTES);
        const asked = performance.now();
        this.#own = Math.max(this.#own, at + part.length);
        await channel.send(at, part, false, signal);
        if (channel.closed) throw closed(channel, start);
        const has = channel.has!;
        if (has < at) {
          // It took nothing of this.
          channel.unsettled = unsettled;
          this.#own = own;
          throw new HeavenError("stdin_offset", `Command ${channel.job} has ${has} bytes of input, so data from offset ${at} would leave a gap. Write what comes from offset ${has} first.`, { job: channel.job, offset: has });
        }
        if (first && offset !== undefined) this.#own = Math.max(this.#own, has);
        if (has > this.#own) throw foreign(channel);
        // The command is not reading: give it a moment.
        if (has === at && performance.now() - asked < 1000) await sleep(REST_MS, signal);
        at = has;
      }
    } catch (err) {
      if (!(err instanceof HeavenError) || err.code === "stdin_closed" || err.offset !== undefined) throw err;
      const message = err.code === "no_answer"
        ? `Heaven did not confirm this write, so command ${channel.job} may have only part of it. Write the same data again with offset ${start}. What the command already has is skipped.`
        : err.message;
      throw new HeavenError(err.code, message, { ...err, offset: start, cause: err });
    }
    channel.unsettled = undefined;
    this.#position = end;
    return channel.state();
  }

  /** Where a write or a close without an offset goes, if that is certain. */
  async #next(signal: AbortSignal | undefined): Promise<number> {
    const channel = this.#shared();
    const { job, unsettled } = channel;
    if (unsettled !== undefined) {
      if (channel.closed) throw closed(channel, unsettled);
      throw new HeavenError("stdin_conflict", `An earlier write to command ${job}, from offset ${unsettled}, is not known to have arrived. Write the same data again with offset ${unsettled}. Or read how much the command has with stdinStatus and go on from there with that offset. Nothing was sent.`, { job, offset: unsettled });
    }
    if (this.#position === undefined) {
      if (!channel.closed) await channel.ask(signal);
      const { has = 0 } = channel;
      if (!channel.closed && has > 0) {
        throw new HeavenError("stdin_offset", `Command ${job} already has ${has} bytes of input. Pass offset ${has} to go on after them, or offset 0 to send the same input again from its start. Nothing was sent.`, { job, offset: has });
      }
      this.#position = 0;
    }
    if (channel.has !== undefined && channel.has > this.#own) throw foreign(channel);
    return this.#position;
  }

  /** `begin` starts the time that the close may take, once its turn has come. */
  async close(offset: number | undefined, signal: AbortSignal | undefined, begin: () => AbortSignal | undefined): Promise<SandboxInput> {
    checkOffset(offset);
    const channel = this.#shared();
    return channel.queue(async () => {
      const limit = begin();
      const end = offset ?? await this.#next(limit);
      if (offset !== undefined && !channel.closed) await channel.ask(limit);
      if (channel.closed) {
        // Nothing is missing if all of it was known to have arrived before.
        if (offset !== undefined && offset !== (channel.has ?? 0)) throw closed(channel, offset);
      } else if (channel.has !== end) {
        throw this.#other(end);
      }
      for (let rest = REST_MS; !channel.closed; rest = Math.min(2 * rest, MAX_REST_MS)) {
        await channel.send(end, NOTHING, true, limit);
        if (channel.closed) break;
        if (channel.has !== end) throw this.#other(end);
        await sleep(rest, limit); // Something before it is still on its way.
      }
      channel.unsettled = undefined;
      this.#position = end;
      this.#own = Math.max(this.#own, end);
      return channel.state();
    }, signal);
  }

  #other(end: number): HeavenError {
    const { job, has = 0 } = this.#shared();
    return new HeavenError("stdin_offset", `Command ${job} has ${has} bytes of input, not ${end}, so its input stays open. ${has < end ? `Write what comes from offset ${has} first.` : `Pass offset ${has} if those bytes are all of it.`}`, { job, offset: has });
  }
}

function checkOffset(offset: number | undefined): void {
  if (offset !== undefined && !(Number.isSafeInteger(offset) && offset >= 0)) throw new RangeError("offset must be a whole number of bytes from 0 up.");
}

function closed({ job, has = 0 }: InputChannel, start: number): HeavenError {
  return new HeavenError("stdin_closed", `Command ${job} takes no more input, because it ended or its input was closed. The input from offset ${Math.max(start, has)} is not known to have arrived. The command's state and exit code say how it ended.`, { job });
}

function foreign({ job, has = 0 }: InputChannel): HeavenError {
  return new HeavenError("stdin_conflict", `Command ${job} has ${has} bytes of input, and some of them were not written with this handle. Let one program write at a time. Pass offset ${has} to go on after them.`, { job, offset: has });
}

const channels = new WeakMap<Heaven, Map<string, WeakRef<InputChannel>>>();

/** What the handles of a command share, for as long as one of them uses it. */
export function inputChannel(client: Heaven, sandbox: string, job: string): InputChannel {
  let known = channels.get(client);
  if (!known) channels.set(client, known = new Map());
  const name = `${sandbox}/${job}`;
  let channel = known.get(name)?.deref();
  if (!channel) {
    for (const [key, ref] of known) if (!ref.deref()) known.delete(key);
    known.set(name, new WeakRef(channel = new InputChannel(client, sandbox, job)));
  }
  return channel;
}

function unlessAborted(before: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return before;
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    before.then(() => (signal.removeEventListener("abort", stop), resolve()));
  });
}
