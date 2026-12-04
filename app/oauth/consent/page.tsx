import { Suspense } from "react";
import { ConsentScreen } from "@/components/oauth/consent-screen";

// Supabase Auth's OAuth 2.1 server sends the user here (Site URL + this path,
// set as the Authorization Path) with ?authorization_id=... when an app such
// as Claude asks to connect. Signed-out users are sent to log in first and
// come back here (lib/supabase/proxy.ts).
export default function ConsentPage() {
  return (
    <Suspense fallback={<p className="text-body text-ink-muted">Loading…</p>}>
      <ConsentScreen />
    </Suspense>
  );
}
