import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Heaven } from "../src/index.ts";

test("sandbox calls honor the CLI project, while an explicit key ignores the login", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hvn-"));
  const saved = process.env;
  t.after(() => {
    process.env = saved;
    rmSync(dir, { recursive: true });
  });
  process.env = { XDG_CONFIG_HOME: dir, LOCALAPPDATA: dir };
  const path = join(dir, "heaven", "sign-in", "runtime.example.json");
  const project = "11111111-2222-4333-8444-555555555555";
  mkdirSync(join(dir, "heaven", "sign-in"), { recursive: true });
  writeFileSync(join(dir, "heaven", "hvn-host"), "runtime.example\n");
  writeFileSync(path, JSON.stringify({ id: "new", token: "hcli_fixture", expires_at: "2099-01-01T00:00:00Z" }));
  writeFileSync(path + ".project", JSON.stringify({ session: "new", project }));
  const seen: string[][] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    seen.push([String(url), new Headers(init?.headers).get("authorization") ?? ""]);
    return Response.json({ sandboxes: [], next_cursor: null });
  };
  const client = new Heaven({ fetch });
  assert.deepEqual(await client.sandboxes.list(), []);
  await assert.rejects(client.request({ path: "/v2/sandboxes", method: "GET", query: { project: "other" } }), /project use/);
  process.env.HEAVEN_PROJECT_ID = "other";
  await assert.rejects(new Heaven({ fetch }).sandboxes.list(), /HEAVEN_PROJECT_ID/);
  delete process.env.HEAVEN_PROJECT_ID;
  writeFileSync(path + ".project", JSON.stringify({ session: "old", project }));
  await assert.rejects(new Heaven({ fetch }).sandboxes.list(), /project use/);
  await client.sandboxes.list();
  writeFileSync(path, JSON.stringify({ id: "new", token: "hcli_fixture", expires_at: "2001-01-01T00:00:00Z" }));
  await assert.rejects(new Heaven({ fetch }).sandboxes.list(), /auth login/);
  process.env.HEAVEN_DOMAIN = "other.example";
  await assert.rejects(new Heaven({ fetch }).sandboxes.list(), /HEAVEN_DOMAIN/);
  process.env.HEAVEN_API_KEY = "explicit";
  await new Heaven({ fetch }).sandboxes.list();
  const local = ["https://runtime.example/v2/sandboxes?limit=200&project=" + project, "Bearer hcli_fixture"];
  assert.deepEqual(seen, [local, local, ["https://other.example/v2/sandboxes?limit=200", "Bearer explicit"]]);
});
