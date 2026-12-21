import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { Heaven, type HeavenOptions } from "../src/index.ts";

export interface Seen {
  method: string;
  url: URL;
  headers: IncomingHttpHeaders;
  body: Buffer;
  /** The body as JSON, when it was. */
  json: any;
}

export type Reply =
  | { status?: number; json: unknown; headers?: Record<string, string> }
  | { status: number; text: string; headers?: Record<string, string> }
  /** Close the connection without answering. */
  | "drop"
  /** Never answer. */
  | "hang";

export async function serve(answer: (req: Seen, n: number) => Reply | Promise<Reply>, options: HeavenOptions = {}) {
  const seen: Seen[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    let json: unknown;
    try {
      json = req.headers["content-type"] === "application/json" ? JSON.parse(body.toString()) : undefined;
    } catch {}
    const s: Seen = { method: req.method!, url: new URL(req.url!, "http://lobby"), headers: req.headers, body, json };
    seen.push(s);
    const reply = await answer(s, seen.length);
    if (reply === "drop") return req.socket.destroy();
    if (reply === "hang") return;
    res.writeHead(reply.status ?? 200, { "Content-Type": "json" in reply ? "application/json" : "text/html", ...reply.headers });
    res.end("json" in reply ? JSON.stringify(reply.json) : reply.text);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const heaven = new Heaven({ apiKey: "heaven1.test", baseUrl: `http://127.0.0.1:${port}`, ...options });
  return {
    heaven,
    seen,
    close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
}

/** A refusal as the lobby sends it. */
export function refusal(status: number, error: Record<string, unknown>, headers?: Record<string, string>): Reply {
  return { status, json: { version: 1, error }, headers };
}
