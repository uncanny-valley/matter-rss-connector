import { AuthorizationError, CimdFetchError, type ConsentDescription, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { isAllowed } from "./allowlist";
import { type Account, Matter, MatterError } from "./matter";

export interface Env {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  MATTER_API_BASE: string;
  /** Comma-separated emails of the Matter accounts that may connect. Unset: any account may. */
  ALLOWED_EMAILS?: string;
}

export interface Props {
  matterToken: string;
  email: string;
}

export const READ_SCOPE = "matter:read";
export const WRITE_SCOPE = "matter:write";

/** The sign-in page: the user pastes their Matter token, which is checked and then stored encrypted in the grant. */
export async function authorize(req: Request, env: Env): Promise<Response> {
  try {
    if (req.method === "GET") return await showPage(req, env);
    if (req.method === "POST") return await submit(req, env);
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  } catch (err) {
    if (err instanceof AuthorizationError && err.redirectTo) return Response.redirect(err.redirectTo, 302);
    if (err instanceof AuthorizationError) return text(err.description);
    if (err instanceof CimdFetchError) return text("This app could not be verified. Try connecting again.");
    throw err;
  }
}

async function showPage(req: Request, env: Env, error?: string): Promise<Response> {
  const request = await env.OAUTH_PROVIDER.parseAuthRequest(req);
  const details = await env.OAUTH_PROVIDER.describeConsent(request);
  const { handle, headers } = await env.OAUTH_PROVIDER.beginConsent(request);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  return new Response(html(details, handle, error), { status: error ? 400 : 200, headers });
}

async function submit(req: Request, env: Env): Promise<Response> {
  const form = await req.clone().formData();
  const handle = String(form.get("handle"));

  if (form.get("decision") !== "approve") {
    const { headers } = await env.OAUTH_PROVIDER.denyConsent(req, handle);
    return new Response(null, { status: 302, headers });
  }

  // Check the token before using up the one-time handle, so a typo only needs a retry.
  const matterToken = String(form.get("token") ?? "").trim();
  const retry = (message: string) => showPage(new Request(req.url), env, message);
  if (!/^mat_[\x21-\x7e]+$/.test(matterToken)) return retry("Matter tokens start with mat_. Copy the whole token.");
  let account: Account;
  try {
    account = await new Matter(matterToken, env.MATTER_API_BASE).account();
  } catch (err) {
    const rejected = err instanceof MatterError && (err.status === 401 || err.status === 403);
    return retry(rejected ? "Matter didn't accept that token. Check it, and that your Matter Pro subscription is active." : "Couldn't reach Matter. Try again in a minute.");
  }

  if (!isAllowed(env, account.email)) return retry("This connector is private, and that Matter account isn't on its list.");

  const scope = form.get("write") ? [READ_SCOPE, WRITE_SCOPE] : [READ_SCOPE];
  const { request, headers } = await env.OAUTH_PROVIDER.approveConsent(req, handle, { scope });
  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request,
    userId: encodeURIComponent(account.id),
    metadata: {},
    scope: request.scope,
    props: { matterToken, email: account.email } satisfies Props,
  });
  headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers });
}

const text = (message: string) =>
  new Response(message, { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function html(details: ConsentDescription, handle: string, error?: string): string {
  const name = escape(details.clientName);
  const publisher = details.clientDomain
    ? `Published by <b>${escape(details.clientDomain)}</b>.`
    : "This app's name is not verified.";
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>Connect Matter</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 10vh auto; padding: 0 1rem; }
  h1 { font-size: 1.4rem; }
  label { display: block; margin: 1rem 0; }
  input[type=password] { box-sizing: border-box; width: 100%; padding: .6rem; font: inherit; }
  button { padding: .6rem 1rem; font: inherit; }
  .error { color: light-dark(#b00020, #ff8a80); }
</style>
<h1>Connect Matter to ${name}</h1>
<p>${publisher} Access will be sent to <b>${escape(details.redirectHost)}</b>.</p>
${details.redirectIsLoopback ? "<p><b>This sends access to an app on your computer.</b> Continue only if you just started connecting from it.</p>" : ""}
${error ? `<p class="error" role="alert">${escape(error)}</p>` : ""}
<form method="post">
  <input type="hidden" name="handle" value="${escape(handle)}">
  <label>Matter API token
    <input type="password" name="token" autocomplete="off" placeholder="mat_…" autofocus>
  </label>
  <p>Get it from <a href="https://web.getmatter.com/settings" target="_blank" rel="noreferrer">Matter settings</a>. Requires Matter Pro.</p>
  <label><input type="checkbox" name="write" value="1" checked> Also allow saving links, moving items, tagging and editing notes</label>
  <button name="decision" value="approve">Connect</button>
  <button name="decision" value="deny">Cancel</button>
</form>
</html>`;
}
