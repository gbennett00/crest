"use server";

import { revalidatePath } from "next/cache";
import { CountryCode, Products } from "plaid";
import { createClient } from "@/lib/supabase/server";
import {
  closeAccount,
  createAccount,
  LedgerError,
  reconcileWithAdjustment,
  reconcileWithRegisterBalance,
  reopenAccount,
} from "@/lib/ledger";
import { getActivePlanId } from "@/lib/plan/active-plan";
import { createPlaidClient } from "@/lib/plaid/client";
import {
  attachExistingAccountToPlaid,
  getPlaidAccountsForItem,
  getUnlinkedAccounts,
  retirePlaidImportedIds,
} from "@/lib/plaid/sync";
import { isRevokedErrorCode } from "@/lib/plaid/connection-health";
import {
  markItemRepaired,
  plaidErrorCode,
  recordItemError,
  syncItemAndRefreshStatus,
} from "@/lib/plaid/item-status";

export async function createManualAccount(formData: FormData) {
  const name = (formData.get("name") as string)?.trim();
  const type = formData.get("type") as
    | "checking"
    | "savings"
    | "credit"
    | "asset"
    | "liability";
  const rawBalance = formData.get("openingBalance") as string;
  const paymentCategoryName =
    (formData.get("paymentCategoryName") as string)?.trim() ||
    `${name} Payment`;

  if (!name) return { error: "Account name is required" };
  if (!["checking", "savings", "credit", "asset", "liability"].includes(type))
    return { error: "Invalid account type" };

  const rawCents = rawBalance ? Math.round(parseFloat(rawBalance) * 100) : 0;
  if (isNaN(rawCents)) return { error: "Invalid opening balance" };
  // Credit card / liability "balance owed" is entered as a positive number by
  // the user but represents debt — store and record it as a negative (outflow
  // from the account).
  const openingBalanceCents =
    type === "credit" || type === "liability" ? -rawCents : rawCents;

  const supabase = await createClient();

  try {
    const planId = await getActivePlanId(supabase);
    let paymentCategoryId: string | null = null;

    if (type === "credit") {
      // Find or create the Credit Cards group (RLS scopes this to the plan).
      const { data: existing } = await supabase
        .from("category_groups")
        .select("id")
        .eq("name", "Credit Cards")
        .maybeSingle();

      let groupId: string;
      if (existing) {
        groupId = existing.id as string;
      } else {
        const { data: newGroup, error: gErr } = await supabase
          .from("category_groups")
          .insert({ name: "Credit Cards", budget_mode: "category", plan_id: planId })
          .select("id")
          .single();
        if (gErr) return { error: gErr.message };
        groupId = (newGroup as { id: string }).id;
      }

      const { data: cat, error: cErr } = await supabase
        .from("categories")
        .insert({ name: paymentCategoryName, group_id: groupId })
        .select("id")
        .single();
      if (cErr) return { error: cErr.message };
      paymentCategoryId = (cat as { id: string }).id;
    }

    await createAccount(supabase, {
      planId,
      name,
      type,
      openingBalanceCents,
      paymentCategoryId,
    });

    revalidatePath("/accounts");
    return { success: true };
  } catch (e) {
    if (e instanceof LedgerError) return { error: e.message };
    return { error: "Failed to create account" };
  }
}

/**
 * "The calculated cleared balance looks right" path: set balance_cents to the
 * register cleared balance and mark cleared lines reconciled.
 */
export async function reconcileMatched(accountId: string) {
  const supabase = await createClient();
  try {
    const result = await reconcileWithRegisterBalance(supabase, accountId);
    revalidatePath("/accounts");
    return { success: true, reconciledAt: result.reconciledAt };
  } catch (e) {
    if (e instanceof LedgerError) return { error: e.message };
    return { error: "Reconciliation failed" };
  }
}

/**
 * "The calculated balance is off" path: write a balance adjustment for the
 * difference (assigned to Ready to Assign on budget accounts; uncategorized
 * on tracking accounts), then reconcile to `actualCents`.
 */
export async function reconcileWithAdjustmentAction(
  accountId: string,
  actualCents: number,
) {
  const supabase = await createClient();
  try {
    const result = await reconcileWithAdjustment(supabase, accountId, actualCents);
    revalidatePath("/accounts");
    return { success: true, reconciledAt: result.reconciledAt };
  } catch (e) {
    if (e instanceof LedgerError) return { error: e.message };
    return { error: "Reconciliation failed" };
  }
}

/**
 * Close an account (mark inactive). Requires every transaction cleared and a
 * zero working balance; the ledger op re-checks this against live data.
 */
export async function closeAccountAction(accountId: string) {
  const supabase = await createClient();
  try {
    await closeAccount(supabase, accountId);
    revalidatePath("/accounts");
    revalidatePath(`/accounts/${accountId}`);
    return { success: true };
  } catch (e) {
    if (e instanceof LedgerError) return { error: e.message };
    return { error: "Failed to close account" };
  }
}

/** Reopen a previously closed account (mark active). */
export async function reopenAccountAction(accountId: string) {
  const supabase = await createClient();
  try {
    await reopenAccount(supabase, accountId);
    revalidatePath("/accounts");
    revalidatePath(`/accounts/${accountId}`);
    return { success: true };
  } catch (e) {
    if (e instanceof LedgerError) return { error: e.message };
    return { error: "Failed to reopen account" };
  }
}

// ---------------------------------------------------------------------------
// Plaid integration
// ---------------------------------------------------------------------------

export async function createLinkToken() {
  const supabase = await createClient();
  try {
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return { error: "Not authenticated" };

    const plaid = createPlaidClient();
    const response = await plaid.linkTokenCreate({
      client_name: "Crest",
      language: "en",
      country_codes: [CountryCode.Us],
      user: { client_user_id: user.id },
      products: [Products.Transactions],
      transactions: { days_requested: 90 },
      webhook: process.env.PLAID_WEBHOOK_URL || undefined,
    });

    return { linkToken: response.data.link_token };
  } catch (e) {
    const message = e instanceof Error ? e.message : "Failed to create link token";
    return { error: message };
  }
}

export async function exchangePublicToken(publicToken: string) {
  const supabase = await createClient();
  try {
    const planId = await getActivePlanId(supabase);
    const plaid = createPlaidClient();

    const exchangeResponse = await plaid.itemPublicTokenExchange({
      public_token: publicToken,
    });
    const { access_token, item_id } = exchangeResponse.data;

    let institutionId: string | null = null;
    let institutionName: string | null = null;
    try {
      const itemResponse = await plaid.itemGet({ access_token });
      institutionId = itemResponse.data.item.institution_id ?? null;
      if (institutionId) {
        const instResponse = await plaid.institutionsGetById({
          institution_id: institutionId,
          country_codes: [CountryCode.Us],
        });
        institutionName = instResponse.data.institution.name;
      }
    } catch {
      // Non-critical — institution name is cosmetic
    }

    const { error: insertError } = await supabase.from("plaid_items").insert({
      plan_id: planId,
      plaid_item_id: item_id,
      access_token,
      institution_id: institutionId,
      institution_name: institutionName,
      status: "good",
    });
    if (insertError) return { error: insertError.message };

    // Don't sync yet — first let the caller decide, per detected bank account,
    // whether to attach it to an existing (e.g. YNAB-imported) Crest account or
    // create a new one. Without this step, an account already populated by the
    // CSV importer would get a disconnected duplicate here instead of being
    // extended forward. See completeAccountLinking.
    const [plaidAccounts, unlinkedAccounts] = await Promise.all([
      getPlaidAccountsForItem(access_token),
      getUnlinkedAccounts(supabase, planId),
    ]);

    return {
      success: true,
      itemId: item_id,
      plaidAccounts: plaidAccounts.map((a) => ({
        id: a.account_id,
        name: a.name ?? a.official_name ?? "Linked Account",
        mask: a.mask ?? null,
        subtype: (a.subtype as string | null) ?? null,
      })),
      unlinkedAccounts,
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : "Failed to exchange token";
    return { error: message };
  }
}

/**
 * Finishes linking after the user maps each Plaid-detected account to either an
 * existing Crest account (attach) or "create new", then runs the first sync.
 */
export async function completeAccountLinking(
  plaidItemId: string,
  mappings: {
    plaidAccountId: string;
    existingAccountId: string | null;
    skip?: boolean;
  }[],
) {
  const supabase = await createClient();
  try {
    const ignoredAccountIds: string[] = [];

    for (const m of mappings) {
      if (m.skip) {
        ignoredAccountIds.push(m.plaidAccountId);
        continue;
      }
      if (m.existingAccountId) {
        await attachExistingAccountToPlaid(
          supabase,
          m.existingAccountId,
          plaidItemId,
          m.plaidAccountId,
        );
      }
    }

    // Persist opt-outs so later syncs (manual / webhook) don't recreate them.
    const { error: ignoreError } = await supabase
      .from("plaid_items")
      .update({ ignored_account_ids: ignoredAccountIds })
      .eq("plaid_item_id", plaidItemId);
    if (ignoreError) return { error: ignoreError.message };

    const { data: itemRow, error } = await supabase
      .from("plaid_items")
      .select("*")
      .eq("plaid_item_id", plaidItemId)
      .single();
    if (error || !itemRow) return { error: "Item not found" };

    const result = await syncItemAndRefreshStatus(supabase, itemRow as never);
    revalidatePath("/accounts");
    return { success: true, ...result };
  } catch (e) {
    const message = e instanceof Error ? e.message : "Failed to complete linking";
    return { error: message };
  }
}

export async function syncLinkedItem(plaidItemId: string) {
  const supabase = await createClient();
  try {
    const { data: itemRow, error } = await supabase
      .from("plaid_items")
      .select("*")
      .eq("plaid_item_id", plaidItemId)
      .single();

    if (error || !itemRow) return { error: "Item not found" };

    const result = await syncItemAndRefreshStatus(supabase, itemRow as never);
    revalidatePath("/accounts");
    return { success: true, ...result };
  } catch (e) {
    const message = e instanceof Error ? e.message : "Sync failed";
    return { error: message };
  }
}

export async function unlinkItem(plaidItemId: string) {
  const supabase = await createClient();
  try {
    const { data: itemRow, error } = await supabase
      .from("plaid_items")
      .select("access_token")
      .eq("plaid_item_id", plaidItemId)
      .single();

    if (error || !itemRow) return { error: "Item not found" };

    const plaid = createPlaidClient();
    try {
      await plaid.itemRemove({
        access_token: (itemRow as { access_token: string }).access_token,
      });
    } catch (e) {
      // Already gone on Plaid's side (revoked by the user, or removed): nothing
      // left to remove there, so carry on detaching it here.
      const code = plaidErrorCode(e);
      if (!code || !isRevokedErrorCode(code)) throw e;
    }

    // Prefix this connection's transaction IDs so that, if the bank is linked
    // again, the new connection's history is matched onto these rows instead of
    // duplicating them (Plaid issues new IDs per connection).
    await retirePlaidImportedIds(supabase, plaidItemId);

    await supabase
      .from("accounts")
      .update({ is_linked: false, plaid_item_id: null, plaid_account_id: null })
      .eq("plaid_item_id", plaidItemId);

    await supabase
      .from("plaid_items")
      .delete()
      .eq("plaid_item_id", plaidItemId);

    revalidatePath("/accounts");
    return { success: true };
  } catch (e) {
    const message = e instanceof Error ? e.message : "Failed to unlink";
    return { error: message };
  }
}

// ---------------------------------------------------------------------------
// Connection repair (Link update mode)
// ---------------------------------------------------------------------------

/**
 * Link token for update mode on an existing Item: re-authenticates or renews
 * consent without creating a new Item, so the same item_id, accounts and sync
 * cursor carry on (no duplicate imports). No `products` — update mode reuses
 * the Item's.
 *
 * If Plaid refuses (the Item no longer exists, e.g. the user revoked access
 * at their bank), it is marked revoked and `relink: true` tells the caller the
 * only fix is to disconnect and link the bank again.
 */
export async function createRepairLinkToken(plaidItemId: string) {
  const supabase = await createClient();
  try {
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return { error: "Not authenticated" };

    const { data: itemRow, error } = await supabase
      .from("plaid_items")
      .select("access_token")
      .eq("plaid_item_id", plaidItemId)
      .single();
    if (error || !itemRow) return { error: "Bank connection not found" };

    const plaid = createPlaidClient();
    try {
      const response = await plaid.linkTokenCreate({
        client_name: "Crest",
        language: "en",
        country_codes: [CountryCode.Us],
        user: { client_user_id: user.id },
        access_token: (itemRow as { access_token: string }).access_token,
        webhook: process.env.PLAID_WEBHOOK_URL || undefined,
      });
      return { linkToken: response.data.link_token };
    } catch (e) {
      const code = plaidErrorCode(e);
      if (code && isRevokedErrorCode(code)) {
        await recordItemError(supabase, plaidItemId, e);
        revalidatePath("/accounts");
        return {
          error: "This connection can't be repaired. Disconnect it, then link the bank again.",
          relink: true,
        };
      }
      throw e;
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : "Failed to start repair";
    return { error: message };
  }
}

/**
 * Called after update-mode Link succeeds. The access token is unchanged (no
 * public token exchange needed). Clears the error, then syncs: anything that
 * piled up while the connection was down comes in now, and the sync's status
 * refresh records Plaid's view of the repaired Item.
 */
export async function completeRepair(plaidItemId: string) {
  const supabase = await createClient();
  try {
    await markItemRepaired(supabase, plaidItemId);

    const { data: itemRow, error } = await supabase
      .from("plaid_items")
      .select("*")
      .eq("plaid_item_id", plaidItemId)
      .single();
    if (error || !itemRow) return { error: "Bank connection not found" };

    try {
      const result = await syncItemAndRefreshStatus(supabase, itemRow as never);
      revalidatePath("/accounts");
      return { success: true, ...result };
    } catch {
      // Repaired, but Plaid may still be fetching (PRODUCT_NOT_READY right after
      // re-auth is common). The webhook will deliver the data when it's ready.
      revalidatePath("/accounts");
      return { success: true, addedCount: 0 };
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : "Failed to finish repair";
    return { error: message };
  }
}
