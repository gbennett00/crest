"use client";

import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import type { OAuthAuthorizationDetails } from "@supabase/supabase-js";
import { Button } from "@/components/ui/button";
import { createClient } from "@/lib/supabase/client";

type State =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "consent"; details: OAuthAuthorizationDetails }
  | { kind: "redirecting" };

export function ConsentScreen() {
  const authorizationId = useSearchParams().get("authorization_id");
  const [state, setState] = useState<State>({ kind: "loading" });
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!authorizationId) {
      setState({ kind: "error", message: "This link is missing its authorization request. Start connecting again from the app." });
      return;
    }
    createClient()
      .auth.oauth.getAuthorizationDetails(authorizationId)
      .then(({ data, error }) => {
        if (error || !data) {
          setState({ kind: "error", message: error?.message ?? "This request has expired. Start connecting again." });
        } else if ("authorization_id" in data) {
          setState({ kind: "consent", details: data });
        } else {
          // Already approved before: go straight back to the app.
          setState({ kind: "redirecting" });
          window.location.assign(data.redirect_url);
        }
      })
      .catch(() => {
        setState({ kind: "error", message: "Couldn't reach the server. Check your connection and try again." });
      });
  }, [authorizationId]);

  async function decide(approve: boolean) {
    if (!authorizationId) return;
    setPending(true);
    const oauth = createClient().auth.oauth;
    let result;
    try {
      result = approve
        ? await oauth.approveAuthorization(authorizationId, { skipBrowserRedirect: true })
        : await oauth.denyAuthorization(authorizationId, { skipBrowserRedirect: true });
    } catch {
      result = { data: null, error: null };
    }
    const { data, error } = result;
    if (error || !data) {
      setPending(false);
      setState({ kind: "error", message: error?.message ?? "Something went wrong. Try again." });
      return;
    }
    setState({ kind: "redirecting" });
    window.location.assign(data.redirect_url);
  }

  if (state.kind === "loading") return <p className="text-body text-ink-muted">Loading…</p>;
  if (state.kind === "redirecting") return <p className="text-body text-ink-muted">Returning to the app…</p>;
  if (state.kind === "error") {
    return (
      <section className="space-y-2 rounded-ds-lg border bg-surface p-5">
        <h1 className="text-headline text-ink">Can&apos;t connect</h1>
        <p className="text-body text-ink-muted">{state.message}</p>
      </section>
    );
  }

  const { details } = state;
  const clientName = details.client.name || "An app";
  return (
    <section className="space-y-4 rounded-ds-lg border bg-surface p-5">
      <div className="space-y-1">
        <h1 className="text-title text-ink">Connect {clientName} to Crest?</h1>
        <p className="text-body text-ink-muted">
          Signed in as <span className="text-ink">{details.user.email}</span>
        </p>
      </div>
      <div className="space-y-2 text-body text-ink">
        <p>{clientName} will be able to, on your current budget:</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>Read your transactions, categories, accounts and budget</li>
          <li>Approve pending transactions and set their categories</li>
        </ul>
        <p className="text-caption text-ink-muted">
          It can&apos;t delete anything or change approved transactions. Redirects to{" "}
          <span className="break-all">{details.redirect_uri}</span>
        </p>
      </div>
      <div className="flex gap-2">
        <Button variant="secondary" className="flex-1" disabled={pending} onClick={() => decide(false)}>
          Deny
        </Button>
        <Button className="flex-1" disabled={pending} onClick={() => decide(true)}>
          Allow
        </Button>
      </div>
    </section>
  );
}
