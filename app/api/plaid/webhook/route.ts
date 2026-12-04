import { NextRequest, NextResponse } from "next/server";
import * as jose from "jose";

import { createPlaidClient } from "@/lib/plaid/client";
import {
  applyItemPatch,
  patchForItemWebhook,
  syncItemAndRefreshStatus,
} from "@/lib/plaid/item-status";
import { createServiceClient } from "@/lib/supabase/service";
import { sendPushToPlan } from "@/lib/push";

const PLAID_WEBHOOK_VERIFICATION_ENABLED =
  process.env.NODE_ENV === "production" ||
  process.env.PLAID_VERIFY_WEBHOOKS === "true";

async function verifyWebhook(
  rawBody: string,
  verificationHeader: string,
): Promise<boolean> {
  if (!PLAID_WEBHOOK_VERIFICATION_ENABLED) return true;

  try {
    const decodedHeader = jose.decodeProtectedHeader(verificationHeader);
    if (decodedHeader.alg !== "ES256" || !decodedHeader.kid) return false;

    const plaid = createPlaidClient();
    const keyResponse = await plaid.webhookVerificationKeyGet({
      key_id: decodedHeader.kid,
    });
    const jwk = keyResponse.data.key;
    const key = await jose.importJWK(jwk as jose.JWK, "ES256");

    const { payload } = await jose.jwtVerify(verificationHeader, key, {
      algorithms: ["ES256"],
      clockTolerance: 300,
    });

    const bodyHash = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(rawBody),
    );
    const expectedHash = Buffer.from(bodyHash).toString("hex");
    const claimedHash = payload.request_body_sha256 as string | undefined;

    if (!claimedHash) return false;
    return expectedHash === claimedHash;
  } catch {
    return false;
  }
}

export async function POST(request: NextRequest) {
  const rawBody = await request.text();
  const verificationHeader = request.headers.get("Plaid-Verification") ?? "";

  const verified = await verifyWebhook(rawBody, verificationHeader);
  if (!verified) {
    return NextResponse.json({ error: "Verification failed" }, { status: 401 });
  }

  const body = JSON.parse(rawBody) as {
    webhook_type: string;
    webhook_code: string;
    item_id: string;
    error?: { error_code: string; error_message: string } | null;
  };

  const supabase = createServiceClient();

  if (
    body.webhook_type === "TRANSACTIONS" &&
    body.webhook_code === "SYNC_UPDATES_AVAILABLE"
  ) {
    const { data: itemRow } = await supabase
      .from("plaid_items")
      .select("*")
      .eq("plaid_item_id", body.item_id)
      .single();

    if (itemRow) {
      let result: Awaited<ReturnType<typeof syncItemAndRefreshStatus>>;
      try {
        result = await syncItemAndRefreshStatus(supabase, itemRow as never, { notify: true });
      } catch (e) {
        console.error(`[plaid webhook] sync failed for item ${body.item_id}`, e);
        return NextResponse.json({ error: "Sync failed" }, { status: 500 });
      }

      // The sync already succeeded and saved its cursor; a push failure must not
      // turn that into a 500 (Plaid would retry the webhook for nothing).
      if (result.addedCount > 0) {
        try {
          const planId = (itemRow as { plan_id: string }).plan_id;
          await sendPushToPlan(supabase, planId, {
            title: "New transactions",
            body: `${result.addedCount} new transaction${result.addedCount === 1 ? "" : "s"} to review`,
            url: "/#pending",
          });
        } catch (e) {
          console.error(`[plaid webhook] push failed for item ${body.item_id}`, e);
        }
      }
    }
  }

  if (body.webhook_type === "ITEM") {
    await handleItemWebhook(supabase, body);
  }

  return NextResponse.json({ received: true });
}

/**
 * ITEM webhooks drive the "needs repair" side of connection health (see
 * lib/plaid/connection-health.ts). applyItemPatch sends the push, and only when
 * the Item newly needs repair, so a repeated ERROR, or a warning the daily
 * check already reported, doesn't page the user again.
 */
async function handleItemWebhook(
  supabase: ReturnType<typeof createServiceClient>,
  body: {
    webhook_code: string;
    item_id: string;
    error?: { error_code: string; error_message: string } | null;
  },
) {
  const patch = patchForItemWebhook(body.webhook_code, body.error);
  if (!patch) return;
  await applyItemPatch(supabase, body.item_id, patch, { notify: true });
}
