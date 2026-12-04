import { getPublicOrigin, metadataCorsOptionsRequestHandler, protectedResourceHandler } from "mcp-handler";

/** Supabase Auth's OAuth 2.1 server; its issuer is the project's /auth/v1 URL. */
export function authServerUrl(): string {
  return `${process.env.NEXT_PUBLIC_SUPABASE_URL!.replace(/\/$/, "")}/auth/v1`;
}

/**
 * RFC 9728 protected resource metadata for the MCP endpoint (/api/mcp), which
 * tells Claude to sign in with Supabase Auth. Served at both the path-suffixed
 * URL the 401 challenge points to and the bare well-known URL.
 */
export function protectedResourceMetadata(req: Request): Response {
  return protectedResourceHandler({
    authServerUrls: [authServerUrl()],
    resourceUrl: `${getPublicOrigin(req)}/api/mcp`,
  })(req);
}

export const metadataOptions = metadataCorsOptionsRequestHandler();
