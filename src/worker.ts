import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { isAllowed } from "./allowlist";
import { authorize, type Env, type Props, READ_SCOPE, WRITE_SCOPE } from "./authorize";
import { Matter } from "./matter";
import { createServer } from "./tools";

async function handleMcp(req: Request, env: Env, props: Props, scope: string[]): Promise<Response> {
  // Checked on every request too, so changing the list also cuts off people who connected earlier.
  if (!isAllowed(env, props.email)) {
    return new Response("This connector is private. If your Matter account is on its list, disconnect and reconnect.", { status: 403 });
  }
  // Stateless: there are no sessions to stream to or end.
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const server = createServer(new Matter(props.matterToken, env.MATTER_API_BASE), scope.includes(WRITE_SCOPE));
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(req);
}

function createProvider(origin: string) {
  return new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: {
      fetch: (req, env, ctx) => {
        const { props, auth } = ctx as unknown as { props: Props; auth: { scope: string[] } };
        return handleMcp(req as unknown as Request, env, props, auth.scope);
      },
    },
    defaultHandler: {
      fetch: async (req, env) => {
        const { pathname } = new URL(req.url);
        if (pathname === "/authorize") return authorize(req as unknown as Request, env);
        if (pathname === "/") return new Response(`Matter connector for Claude. Add ${origin}/mcp as a custom connector.\n`);
        return new Response("Not found", { status: 404 });
      },
    },
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: [READ_SCOPE, WRITE_SCOPE],
    refreshTokenIdleTTL: 90 * 24 * 60 * 60, // Reconnect only after 90 days without use.
    resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin], resource_name: "Matter" },
  });
}

// The OAuth metadata needs this Worker's own URL, so there is one provider per hostname it is reached on.
const providers = new Map<string, OAuthProvider<Env>>();

export default {
  fetch(req, env, ctx) {
    const { origin } = new URL(req.url);
    let provider = providers.get(origin);
    if (!provider) providers.set(origin, (provider = createProvider(origin)));
    return provider.fetch(req, env, ctx);
  },
} satisfies ExportedHandler<Env>;
