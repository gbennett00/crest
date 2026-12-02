import { createClient as createSupabaseClient } from "@supabase/supabase-js";

/**
 * A client that acts as whoever owns `accessToken` (a Supabase user JWT, e.g.
 * one issued to Claude by the OAuth server for the MCP endpoint), so RLS
 * applies exactly as in the app. No cookies, no session storage. Create one
 * per request.
 */
export function createTokenClient(accessToken: string) {
  return createSupabaseClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      global: { headers: { Authorization: `Bearer ${accessToken}` } },
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    },
  );
}
