// Runs the Worker in workerd against a mock Matter API: OAuth sign-in, then tool calls through the MCP client.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { unstable_startWorker } from "wrangler";
import { isAllowed } from "../src/allowlist";

const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const item = {
  object: "item", id: "itm_1", title: "Hello", url: "https://example.com/a", site_name: "Example",
  author: { object: "author", id: "aut_1", name: "Ann" }, content_type: "article", status: "inbox",
  processing_status: "completed", is_favorite: false, reading_progress: 0, word_count: 2, image_url: null,
  excerpt: null, tags: [], updated_at: "2026-01-01T00:00:00Z",
};
const list = (results: unknown[]) => ({ object: "list", results, has_more: true, next_cursor: "cur_2" });

let calls: { method: string; url: string; body: any }[] = [];
let mock: Server;
let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
let origin: string;

const bindings = (allowed: string) => ({
  MATTER_API_BASE: { type: "plain_text" as const, value: `http://127.0.0.1:${(mock.address() as AddressInfo).port}` },
  ALLOWED_EMAILS: { type: "plain_text" as const, value: allowed },
});

before(async () => {
  mock = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const send = (status: number, body?: unknown, headers = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (req.headers.authorization === "Bearer mat_other") {
      return send(200, { object: "account", id: "act_2", name: "B", email: "b@example.com", rate_limit: {} });
    }
    if (req.headers.authorization !== "Bearer mat_good") return send(401, { error: { code: "unauthorized", message: "no" } });
    const { pathname } = new URL(req.url!, "http://mock");
    if (pathname === "/me") return send(200, { object: "account", id: "act_1", name: "A", email: "a@example.com", rate_limit: {} });
    calls.push({ method: req.method!, url: req.url!, body: raw ? JSON.parse(raw) : undefined });
    if (pathname === "/items/itm_limited") return send(429, {}, { "Retry-After": "7" });
    if (req.method === "DELETE") return send(204);
    if (pathname === "/items" && req.method === "GET") return send(200, list([item]));
    if (pathname === "/search") return send(200, { object: "search_results", items: list([item]) });
    return send(200, { ...item, markdown: "x".repeat(1500) });
  });
  await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", resolve));
  worker = await unstable_startWorker({
    config: "wrangler.jsonc",
    bindings: bindings("A@example.com"),
    dev: { server: { hostname: "127.0.0.1", port: 0 }, inspector: false, logLevel: "error", persist: false },
  });
  origin = (await worker.url).origin;
});

after(async () => {
  await worker?.dispose();
  mock?.closeAllConnections();
  mock?.close();
});

async function openSignIn() {
  const registered = await fetch(`${origin}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "<b>Claude</b>", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" }),
  });
  assert.equal(registered.status, 201, await registered.clone().text());
  const { client_id } = (await registered.json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const url = `${origin}/authorize?` + new URLSearchParams({
    response_type: "code", client_id, redirect_uri: CALLBACK, state: "s1", resource: `${origin}/mcp`,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
  });
  const page = await fetch(url);
  const html = await page.text();
  assert.equal(page.status, 200, html);
  return { client_id, verifier, url, html, cookie: cookieOf(page), handle: handleOf(html) };
}
const cookieOf = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
const handleOf = (html: string) => html.match(/name="handle" value="([^"]+)"/)![1];
const submit = (url: string, cookie: string, fields: Record<string, string>) =>
  fetch(url, { method: "POST", redirect: "manual", headers: { Cookie: cookie, Origin: origin }, body: new URLSearchParams(fields) });

async function connect(write: boolean) {
  const s = await openSignIn();
  const res = await submit(s.url, s.cookie, { handle: s.handle, token: "mat_good", decision: "approve", ...(write && { write: "1" }) });
  assert.equal(res.status, 302, await res.clone().text());
  const back = new URL(res.headers.get("location")!);
  assert.equal(back.origin + back.pathname, CALLBACK);
  assert.equal(back.searchParams.get("state"), "s1");
  const token = await fetch(`${origin}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code", code: back.searchParams.get("code")!, client_id: s.client_id,
      redirect_uri: CALLBACK, code_verifier: s.verifier, resource: `${origin}/mcp`,
    }),
  });
  const tokens = (await token.json()) as { access_token: string; refresh_token: string };
  assert.ok(tokens.access_token && tokens.refresh_token, JSON.stringify(tokens));
  assert.ok(!JSON.stringify(tokens).includes("mat_good"));
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
  }));
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  calls = [];
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { isError: !!res.isError, text: res.content[0].text, json: () => JSON.parse(res.content[0].text) };
}

test("unauthenticated requests are challenged with discoverable metadata", async () => {
  const res = await fetch(`${origin}/mcp`, { method: "POST", body: "{}" });
  assert.equal(res.status, 401);
  const metadataUrl = res.headers.get("www-authenticate")!.match(/resource_metadata="([^"]+)"/)![1];
  const metadata = (await (await fetch(metadataUrl)).json()) as { resource: string };
  assert.equal(metadata.resource, `${origin}/mcp`);
});

test("sign-in escapes the client name, and a wrong token can be retried", async () => {
  const s = await openSignIn();
  assert.ok(!s.html.includes("<b>Claude</b>"));
  assert.ok(s.html.includes("claude.ai"));
  const wrong = await submit(s.url, s.cookie, { handle: s.handle, token: "mat_bad", decision: "approve" });
  const html = await wrong.text();
  assert.equal(wrong.status, 400);
  assert.match(html, /didn&#39;t accept that token/);
  const ok = await submit(s.url, cookieOf(wrong), { handle: handleOf(html), token: "mat_good", decision: "approve" });
  assert.equal(ok.status, 302);
});

test("sign-in rejects a form from another browser, and Cancel returns to the client", async () => {
  const s = await openSignIn();
  const forged = await submit(s.url, "", { handle: s.handle, token: "mat_good", decision: "approve" });
  assert.equal(forged.status, 400);
  const denied = await submit(s.url, s.cookie, { handle: s.handle, decision: "deny" });
  assert.match(denied.headers.get("location")!, /error=access_denied/);
});

test("read-only access exposes no write tools", async () => {
  const client = await connect(false);
  const { tools } = await client.listTools();
  assert.equal(tools.length, 6);
  assert.ok(tools.every((t) => t.annotations?.readOnlyHint));
  await client.close();
});

test("tools send the right requests to Matter", async () => {
  const client = await connect(true);
  assert.equal((await client.listTools()).tools.length, 11);

  const inbox = await call(client, "list_items", { status: ["inbox"] });
  assert.equal(calls[0].url, "/items?status=inbox&order=inbox_position&limit=25");
  assert.deepEqual(inbox.json().next_cursor, "cur_2");
  assert.equal(inbox.json().results[0].author, "Ann");

  await call(client, "list_items", { status: ["queue", "archive"], favorites_only: true });
  assert.equal(calls[0].url, "/items?status=queue%2Carchive&is_favorite=true&order=library_position&limit=25");

  await call(client, "search_items", { query: "site:example.com" });
  assert.match(calls[0].url, /^\/search\?.*type=items/);

  const first = await call(client, "read_item", { item_id: "itm_1", max_chars: 1000 });
  assert.equal(first.json().next_offset, 1000);
  const rest = await call(client, "read_item", { item_id: "itm_1", max_chars: 1000, offset: 1000 });
  assert.equal(rest.json().text.length, 500);
  assert.equal(rest.json().next_offset, null);

  await call(client, "update_item", { item_id: "itm_1", is_favorite: false, reading_progress: 0 });
  assert.deepEqual(calls[0], { method: "PATCH", url: "/items/itm_1", body: { is_favorite: false, reading_progress: 0 } });
  await call(client, "set_highlight_note", { highlight_id: "ann_1", note: null });
  assert.deepEqual(calls[0].body, { note: null });
  await call(client, "save_item", { url: "https://example.com/b" });
  assert.deepEqual(calls[0].body, { url: "https://example.com/b", status: "queue" });
  assert.equal((await call(client, "remove_tag", { item_id: "itm_1", tag_id: "tag_1" })).isError, false);

  for (const [name, args] of [["update_item", { item_id: "itm_1" }], ["read_item", { item_id: "itm_1/../../me" }]] as const) {
    assert.equal((await call(client, name, args)).isError, true);
    assert.equal(calls.length, 0);
  }
  const limited = await call(client, "read_item", { item_id: "itm_limited" });
  assert.ok(limited.isError);
  assert.match(limited.text, /Retry after: 7/);
  await client.close();
});

test("ALLOWED_EMAILS: unset allows anyone, empty allows no one", () => {
  assert.equal(isAllowed({}, "a@example.com"), true);
  assert.equal(isAllowed({ ALLOWED_EMAILS: " " }, "a@example.com"), false);
  assert.equal(isAllowed({ ALLOWED_EMAILS: "a@example.com, B@example.com" }, "b@example.com"), true);
  assert.equal(isAllowed({ ALLOWED_EMAILS: "a@example.com" }, undefined), false);
  assert.equal(isAllowed({ ALLOWED_EMAILS: "aa@example.com" }, "a@example.com"), false);
});

test("accounts not on the list can't sign in", async () => {
  const s = await openSignIn();
  const res = await submit(s.url, s.cookie, { handle: s.handle, token: "mat_other", decision: "approve" });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /connector is private/);
});

// Last: it changes the running Worker's settings.
test("removing an account from the list cuts off its existing connection", async () => {
  const client = await connect(true);
  await client.listTools();
  await worker.patchConfig({ bindings: bindings("b@example.com") });
  await assert.rejects(async () => {
    for (let i = 0; i < 50; i++) {
      await client.listTools();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }, /connector is private/);
});
