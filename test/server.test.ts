import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer as createHttp, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, expect, test } from "vitest";
import { assertModelId, HiggsfieldApi, readCredentials } from "../src/api.js";
import { catalog, validateInput } from "../src/catalog.js";
import { createServer } from "../src/server.js";

const MUSE = "meta/muse-image-2.0/text-to-image";
const EDIT = "meta/muse-image-2.0/edit";
interface Call { method: string; path: string; headers: IncomingHttpHeaders; body: string }
type Reply = { drop?: boolean; delay?: number; status?: number; json?: unknown; raw?: string; type?: string };

let http: Server, base: string, calls: Call[], dir: string, client: Client;
let routes: Record<string, (call: Call, n: number) => Reply>;

beforeEach(async () => {
  calls = [];
  routes = {};
  dir = await mkdtemp(join(tmpdir(), "hf-mcp-"));
  process.env.HIGGSFIELD_OUTPUT_DIR = join(dir, "out");
  process.env.HIGGSFIELD_STATE_DIR = join(dir, "state");
  http = createHttp((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c)).on("end", () => {
      const call = { method: req.method!, path: req.url!, headers: req.headers, body };
      calls.push(call);
      const key = `${call.method} ${call.path}`;
      const reply = routes[key]?.(call, calls.filter((c) => `${c.method} ${c.path}` === key).length) ?? { status: 404, json: { detail: "no route" } };
      if (reply.drop) return void req.socket.destroy();
      setTimeout(() => {
      res.writeHead(reply.status ?? 200, { "content-type": reply.type ?? "application/json" });
      res.end(reply.raw ?? (reply.json === undefined ? "" : JSON.stringify(reply.json)));
      }, reply.delay ?? 0);
    });
  });
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "1" });
  await Promise.all([createServer(new HiggsfieldApi(() => ({ apiKey: "id", apiSecret: "secret" }), base)).connect(a), client.connect(b)]);
});
afterEach(async () => { await client.close(); http.closeAllConnections(); http.close(); });

const run = async (name: string, args: Record<string, unknown>) => {
  const result: any = await client.callTool({ name, arguments: args });
  return { error: Boolean(result.isError), text: result.content[0].text as string };
};
const posts = (path: string) => calls.filter((c) => c.method === "POST" && c.path === path);
const queued = { json: { status: "queued", request_id: "r1" } };
const done = () => ({ json: { status: "completed", request_id: "r1", images: [{ url: `${base}/out.png` }] } });

test("every documented example matches its own schema", () => {
  const bad = catalog.models.flatMap((m) => validateInput(m, m.example).map((p) => `${m.id}: ${p}`));
  expect(bad).toEqual([]);
  expect(catalog.models.length).toBeGreaterThan(90);
});

test("generate submits through the API, waits and saves the file", async () => {
  routes = { [`POST /${MUSE}`]: () => queued, "GET /requests/r1/status": done, "GET /out.png": () => ({ raw: "PNG", type: "image/png" }) };
  const { error, text } = await run("generate", { model: MUSE, input: { prompt: "hi" } });
  expect(error).toBe(false);
  const [file] = JSON.parse(text).saved_files;
  expect(await readFile(file, "utf8")).toBe("PNG");
  const [post] = posts(`/${MUSE}`);
  expect(post!.headers.authorization).toBe("Key id:secret");
  expect(post!.headers["idempotency-key"]).toMatch(/^[\w-]{36}$/);
  expect(JSON.parse(post!.body)).toEqual({ prompt: "hi" });
  expect(calls.find((c) => c.path === "/out.png")!.headers.authorization).toBeUndefined();
});

test("a server error is retried with the same idempotency key", async () => {
  routes = { [`POST /${MUSE}`]: (_c, n) => (n === 1 ? { status: 500, json: {} } : queued) };
  const { error } = await run("generate", { model: MUSE, input: { prompt: "hi" }, wait_seconds: 0 });
  expect(error).toBe(false);
  const keys = posts(`/${MUSE}`).map((c) => c.headers["idempotency-key"]);
  expect(keys).toHaveLength(2);
  expect(new Set(keys).size).toBe(1);
});

test("a repeated failure hands back the key needed for a safe retry", async () => {
  routes = { [`POST /${MUSE}`]: () => ({ status: 500, json: {} }) };
  const { error, text } = await run("generate", { model: MUSE, input: { prompt: "hi" } });
  expect(error).toBe(true);
  expect(text).toContain(String(posts(`/${MUSE}`)[0]!.headers["idempotency-key"]));
});

test("rejected requests are not retried", async () => {
  for (const status of [400, 401, 403, 422]) {
    routes = { [`POST /${MUSE}`]: () => ({ status, json: { detail: "nope" } }) };
    calls = [];
    const { error, text } = await run("generate", { model: MUSE, input: { prompt: "hi" } });
    expect(error).toBe(true);
    expect(text).toContain(String(status));
    expect(calls).toHaveLength(1);
  }
});

test("invalid input is stopped before any network call", async () => {
  const file = join(dir, "a.png");
  await writeFile(file, "x");
  const { error, text } = await run("generate", { model: EDIT, input: { image_urls: [file], resolution: "9k" } });
  expect(error).toBe(true);
  expect(text).toContain("prompt");
  expect(text).toContain("1k, 2k");
  expect((await run("generate", { model: "meta/muse-image-9", input: {} })).text).toContain(MUSE);
  expect(calls).toHaveLength(0);
});

test("local files are uploaded once with the signed headers", async () => {
  const file = join(dir, "a.png");
  await writeFile(file, "IMG");
  routes = {
    "POST /files/generate-upload-url": () => ({ json: { public_url: "https://cdn/a.png", upload_url: `${base}/put`, upload_headers: { "Content-Type": "image/png", "x-amz-tagging": "retention=temporary" } } }),
    "PUT /put": () => ({}),
    [`POST /${EDIT}`]: () => queued,
  };
  const { error } = await run("generate", { model: EDIT, input: { prompt: "p", image_urls: [file, file, "https://x/b.png"] }, wait_seconds: 0 });
  expect(error).toBe(false);
  expect(JSON.parse(posts(`/${EDIT}`)[0]!.body).image_urls).toEqual(["https://cdn/a.png", "https://cdn/a.png", "https://x/b.png"]);
  const puts = calls.filter((c) => c.method === "PUT");
  expect(puts).toHaveLength(1);
  expect(puts[0]!.headers["x-amz-tagging"]).toBe("retention=temporary");
  expect(puts[0]!.headers.authorization).toBeUndefined();
});

test("non-media and missing files are refused before anything is sent", async () => {
  const secret = join(dir, ".env");
  await writeFile(secret, "KEY=1");
  for (const path of [secret, join(dir, "missing.png"), "relative.png"]) {
    expect((await run("generate", { model: EDIT, input: { prompt: "p", image_urls: [path] } })).error).toBe(true);
  }
  expect((await run("upload_file", { path: secret })).error).toBe(true);
  expect(calls).toHaveLength(0);
});

test("a running job returns its request_id instead of failing", async () => {
  routes = { [`POST /${MUSE}`]: () => queued, "GET /requests/r1/status": () => ({ json: { status: "in_progress", request_id: "r1" } }) };
  const { text } = await run("generate", { model: MUSE, input: { prompt: "hi" }, wait_seconds: 1 });
  expect(JSON.parse(text)).toMatchObject({ status: "in_progress", request_id: "r1" });
  routes["GET /requests/r1/status"] = () => ({ status: 401, json: { detail: "x" } });
  const lost = await run("generate", { model: MUSE, input: { prompt: "hi" }, wait_seconds: 1 });
  expect(lost.error).toBe(false);
  expect(JSON.parse(lost.text).request_id).toBe("r1");
});

test("canceled ends the wait, and a failed download still returns the URL", async () => {
  routes = { "GET /requests/r1/status": () => ({ json: { status: "canceled", request_id: "r1" } }) };
  expect(JSON.parse((await run("get_request", { request_id: "r1" })).text).status).toBe("canceled");
  routes = { "GET /requests/r1/status": done };
  const result = JSON.parse((await run("get_request", { request_id: "r1" })).text);
  expect(result.images[0].url).toBe(`${base}/out.png`);
  expect(result.download_errors).toHaveLength(1);
});

const uploads = () => {
  let n = 0;
  return {
    "POST /files/generate-upload-url": () => ({ json: { public_url: `https://cdn/${++n}.png`, upload_url: `${base}/put` } }),
    "PUT /put": () => ({ delay: 300 }),
  };
};

test("retrying with the key repeats the same body, even with local files", async () => {
  const file = join(dir, "a.png");
  await writeFile(file, "IMG");
  const args = { model: EDIT, input: { prompt: "p", image_urls: [file] }, wait_seconds: 0 };
  routes = { ...uploads(), [`POST /${EDIT}`]: (_c, n) => (n <= 3 ? { drop: true } : queued) };
  const { text } = await run("generate", args);
  const key = text.match(/idempotency_key "([^"]+)"/)![1];
  expect(JSON.parse((await run("list_requests", {})).text)[0].idempotency_key).toBe(key);
  expect((await run("generate", { ...args, input: { prompt: "other", image_urls: [file] }, idempotency_key: key })).error).toBe(true);
  expect((await run("generate", { ...args, idempotency_key: key })).error).toBe(false);
  const sent = posts(`/${EDIT}`);
  expect(sent).toHaveLength(4);
  expect(new Set(sent.map((c) => c.body)).size).toBe(1);
  expect(new Set(sent.map((c) => c.headers["idempotency-key"]))).toEqual(new Set([key]));
  // Once accepted, the key leads back to the job without another submission.
  expect(JSON.parse((await run("generate", { ...args, idempotency_key: key })).text).request_id).toBe("r1");
  expect(posts(`/${EDIT}`)).toHaveLength(4);
  expect(JSON.parse((await run("list_requests", {})).text)[0].request_id).toBe("r1");
});

test("a rejection after a lost response still gives the key", async () => {
  routes = { [`POST /${MUSE}`]: (_c, n) => (n === 1 ? { drop: true } : { status: 429, json: { detail: { retry_after_seconds: 60 } } }) };
  const { text } = await run("generate", { model: MUSE, input: { prompt: "hi" } });
  expect(text).toContain("idempotency_key");
  expect(text).toContain("Wait 60 seconds");
});

test("canceling during an upload submits nothing", async () => {
  const file = join(dir, "a.png");
  await writeFile(file, "IMG");
  routes = { ...uploads(), [`POST /${EDIT}`]: () => queued };
  const abort = new AbortController();
  const pending = client.callTool({ name: "generate", arguments: { model: EDIT, input: { prompt: "p", image_urls: [file] } } }, undefined, { signal: abort.signal });
  setTimeout(() => abort.abort(), 150);
  await expect(pending).rejects.toThrow();
  await new Promise((r) => setTimeout(r, 500));
  expect(posts(`/${EDIT}`)).toHaveLength(0);
});

test("a character whose response was lost is not reported as unsent", async () => {
  routes = { "POST /v1/custom-references": () => ({ drop: true }) };
  const { text } = await run("create_character", { name: "a", images: ["https://x/a.png"], model_version: "v2" });
  expect(text).toContain("list_characters");
  expect(calls).toHaveLength(1);
});

test("parallel and repeated downloads give one good file", async () => {
  routes = { "GET /requests/r1/status": done, "GET /out.png": () => ({ raw: "PNG", type: "image/png", delay: 100 }) };
  const get = async () => JSON.parse((await run("get_request", { request_id: "r1" })).text);
  for (const r of [...(await Promise.all([get(), get()])), await get()]) {
    expect(r.download_errors).toBeUndefined();
    expect(await readFile(r.saved_files[0], "utf8")).toBe("PNG");
  }
  expect(calls.filter((c) => c.path === "/out.png").length).toBeLessThanOrEqual(2);
});

test("decimal steps are validated without rounding errors", () => {
  const model = catalog.models.find((m) => m.id === "kling-video/v2.6/pro/text-to-video")!;
  for (let i = 0; i <= 100; i++) expect(validateInput(model, { prompt: "p", cfg_scale: i / 100 })).toEqual([]);
  expect(validateInput(model, { prompt: "p", cfg_scale: 0.555 })).not.toEqual([]);
});

test("missing credentials fail at once", async () => {
  const api = new HiggsfieldApi(() => readCredentials({}), base);
  await expect(api.waitFor("r1", 60)).rejects.toThrow(/HF_API_KEY_ID/);
});

test("model IDs cannot change the host or path", () => {
  for (const id of ["https://evil.com/x", "//evil.com", "a/../b", "a?b=1", "/a", "a//b", ""]) expect(() => assertModelId(id)).toThrow();
  for (const { id } of catalog.models) expect(() => assertModelId(id)).not.toThrow();
});

test("credentials are read from each supported variable", () => {
  const want = { apiKey: "a", apiSecret: "b" };
  expect(readCredentials({ HF_CREDENTIALS: "a:b" })).toEqual(want);
  expect(readCredentials({ HF_API_KEY_ID: "a", HF_API_KEY_SECRET: "b" })).toEqual(want);
  expect(readCredentials({ HF_API_KEY: "a", HF_API_SECRET: "b" })).toEqual(want);
  expect(readCredentials({ HF_API_KEY_ID: "a\r", HF_API_KEY_SECRET: "b\n" })).toEqual(want);
  expect(() => readCredentials({ HF_API_KEY_ID: "a\rx", HF_API_KEY_SECRET: "b" })).toThrow(/invalid characters/);
  expect(() => readCredentials({})).toThrow(/HF_API_KEY_ID/);
  expect(() => readCredentials({ HF_CREDENTIALS: "a" })).toThrow(/KEY_ID:KEY_SECRET/);
});
