import { revalidatePath } from "next/cache";
import { createMcpHandler, withMcpAuth } from "mcp-handler";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { createTokenClient } from "@/lib/supabase/token";
import { registerCrestTools, SERVER_INSTRUCTIONS } from "@/lib/mcp/tools";

// Remote MCP server for Claude.ai (Settings → Connectors → Add custom
// connector, URL https://<app>/api/mcp). Claude signs in through Supabase
// Auth's OAuth 2.1 server (consent page: app/oauth/consent) and calls this
// endpoint with the user's Supabase access token. The tools use a client
// authenticated with that token, so RLS limits them to the user's active plan.

async function verifyToken(_req: Request, bearerToken?: string): Promise<AuthInfo | undefined> {
  if (!bearerToken) return undefined;
  const { data, error } = await createTokenClient(bearerToken).auth.getClaims(bearerToken);
  if (error || !data?.claims?.sub) return undefined;
  const claims = data.claims as { sub: string; exp?: number; client_id?: string; scope?: string };
  return {
    token: bearerToken,
    clientId: claims.client_id ?? "",
    scopes: claims.scope ? claims.scope.split(" ") : [],
    expiresAt: claims.exp,
    extra: { userId: claims.sub },
  };
}

function revalidateLedgerPages() {
  revalidatePath("/accounts", "layout");
  revalidatePath("/");
  revalidatePath("/budget");
}

const authed = withMcpAuth(
  (req) => {
    // withMcpAuth only lets verified requests through (required: true).
    const token = req.auth!.token;
    const handler = createMcpHandler(
      (server) => registerCrestTools(server, createTokenClient(token), revalidateLedgerPages),
      { serverInfo: { name: "crest", version: "1.0.0" }, instructions: SERVER_INSTRUCTIONS },
    );
    return handler(req);
  },
  verifyToken,
  { required: true, resourceMetadataPath: "/.well-known/oauth-protected-resource/api/mcp" },
);

export { authed as GET, authed as POST, authed as DELETE };
