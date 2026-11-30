import type { SupabaseClient } from "@supabase/supabase-js";
import type { AccountBase, Transaction, RemovedTransaction } from "plaid";

import {
  applyCategorySuggestions,
  upsertTransaction,
  updateTransaction,
  deleteTransaction,
  syncBankClearedBalance,
  createAccount,
  RECONCILIATION_ADJUSTMENT_PAYEE,
} from "@/lib/ledger";
import type { AccountType } from "@/lib/ledger/types";
import { createPlaidClient } from "./client";
import {
  plaidAccountTypeToCrest,
  plaidBalanceToBalanceCents,
  plaidTxnToUpsertInput,
} from "./mapping";
import { MATCH_WINDOW_DAYS, selectAdoptionMatch, type AdoptionCandidate } from "./match";

/** History requested when linking (Link `transactions.days_requested`). */
export const TRANSACTIONS_DAYS_REQUESTED = 90;

/** Oldest txn_date an incoming Plaid transaction could be matched onto, with a week's slack. */
function adoptionCutoffDate(now: Date = new Date()): string {
  const days = TRANSACTIONS_DAYS_REQUESTED + MATCH_WINDOW_DAYS + 7;
  return new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
}

/** Prefix `plaid_retire_imported_ids` puts on an earlier connection's IDs. */
export const RETIRED_PLAID_ID_PREFIX = "plaid-prev:";

type PlaidItemRow = {
  id: string;
  plan_id: string;
  plaid_item_id: string;
  access_token: string;
  transactions_cursor: string | null;
  /** Plaid account ids the user opted out of tracking; never created or synced. */
  ignored_account_ids: string[] | null;
};

type SyncResult = {
  addedCount: number;
  modifiedCount: number;
  removedCount: number;
  accountsCreated: number;
  /** YNAB-imported rows adopted by a matching Plaid txn instead of duplicated. */
  adoptedCount: number;
};

/**
 * Crest accounts in this plan not yet attached to any Plaid account — candidates
 * for the user to link an incoming Plaid Item's accounts onto, instead of always
 * creating a new (duplicate) account per bank account.
 */
export async function getUnlinkedAccounts(
  client: SupabaseClient,
  planId: string,
): Promise<{ id: string; name: string; type: AccountType }[]> {
  const { data, error } = await client
    .from("accounts")
    .select("id, name, type")
    .eq("plan_id", planId)
    .eq("is_active", true)
    .is("plaid_account_id", null);

  if (error) throw new Error(error.message);
  return (data ?? []).map((row) => ({
    id: row.id as string,
    name: row.name as string,
    type: row.type as AccountType,
  }));
}

/** Metadata for the accounts on a just-exchanged Plaid Item, before any sync has run. */
export async function getPlaidAccountsForItem(accessToken: string): Promise<AccountBase[]> {
  const plaid = createPlaidClient();
  const response = await plaid.accountsGet({ access_token: accessToken });
  return response.data.accounts;
}

/**
 * Attaches an existing Crest account to a Plaid account instead of letting
 * ensureAccountExists create a new one. Call before syncItem — resolveAccountMap
 * will then find this account already linked and syncItem will extend its
 * history forward rather than starting a disconnected duplicate.
 */
export async function attachExistingAccountToPlaid(
  client: SupabaseClient,
  accountId: string,
  plaidItemId: string,
  plaidAccountId: string,
): Promise<void> {
  // The account has no live connection, so any plain Plaid IDs in it are from
  // an earlier one. Retire them so the new connection's history is matched onto
  // those rows instead of duplicating them.
  await retirePlaidImportedIds(client, accountId);

  const { error } = await client
    .from("accounts")
    .update({
      plaid_item_id: plaidItemId,
      plaid_account_id: plaidAccountId,
      is_linked: true,
    })
    .eq("id", accountId);

  if (error) throw new Error(error.message);
}

/**
 * Loads the pool of existing transactions in the given accounts that a Plaid
 * txn may be adopted onto instead of duplicated (see match.ts). Eligible rows
 * are ones the user entered or imported that aren't yet tied to Plaid:
 *
 *   - manual entries (`imported_id IS NULL`), and
 *   - YNAB CSV imports (`imported_id LIKE 'csv:%'`), including transfer legs
 *     (`csv:transfer:...`) — a credit card payment is a transfer, and Plaid
 *     reports each side as an ordinary single-account transaction with no
 *     notion of the Crest transfer linkage, so its legs must be adoptable too
 *     or every payment duplicates on migration.
 *
 *   - rows from a disconnected Plaid connection (`imported_id LIKE
 *     'plaid-prev:%'`). Plaid gives every new Item fresh `transaction_id`s, even
 *     for the same bank account, so after a disconnect and relink the new
 *     connection's history (up to `days_requested`, often delivered over several
 *     syncs) would otherwise duplicate everything the old one imported.
 *     Attaching an account to a new connection prefixes the old IDs
 *     (`plaid_retire_imported_ids`), and adopting a row replaces the prefix with
 *     the new ID, which takes it out of the pool.
 *
 * Only rows recent enough to match anything are loaded: a new connection's
 * history reaches back TRANSACTIONS_DAYS_REQUESTED days, and a match must be
 * within MATCH_WINDOW_DAYS of it.
 *
 * Everything else is deliberately excluded:
 *   - rows from the current connection (a plain Plaid `transaction_id`): IDs are
 *     stable within a connection, so exact ID matching is always right and
 *     amount-and-date matching could only merge two real same-amount purchases;
 *   - opening balances (`crest:opening_balance`) — excluded by the id filter;
 *   - reconciliation adjustments (null id, but a distinctive payee) — excluded here.
 *
 * Adopting a transfer leg only ever rewrites its `imported_id`/`cleared_at`
 * (see adoptTransaction) — `transfer_account_id`, `amount_cents`, and
 * `txn_date` are untouched, so the transfer's two-sided linkage (matched
 * elsewhere by opposite account + negated amount + same date) survives.
 */
async function loadAdoptionCandidates(
  client: SupabaseClient,
  accountIds: string[],
): Promise<Map<string, AdoptionCandidate[]>> {
  const pools = new Map<string, AdoptionCandidate[]>();
  if (accountIds.length === 0) return pools;

  const { data, error } = await client
    .from("transactions")
    .select("id, account_id, amount_cents, txn_date, imported_id, payee, transfer_account_id")
    .in("account_id", accountIds)
    .gte("txn_date", adoptionCutoffDate())
    .or(
      `imported_id.is.null,imported_id.like.csv:*,imported_id.like.${RETIRED_PLAID_ID_PREFIX}*`,
    );

  if (error) throw new Error(error.message);

  for (const row of data ?? []) {
    // A reconciliation adjustment is a synthetic null-id line — never adopt it.
    if ((row.payee as string | null) === RECONCILIATION_ADJUSTMENT_PAYEE) continue;

    const accountId = row.account_id as string;
    const pool = pools.get(accountId) ?? [];
    pool.push({
      id: row.id as string,
      amountCents: row.amount_cents as number,
      txnDate: row.txn_date as string,
    });
    pools.set(accountId, pool);
  }

  return pools;
}

/**
 * Adopts an existing row (manual, YNAB-imported, or from an earlier Plaid
 * connection) onto an incoming Plaid transaction:
 * rewrites its `imported_id` to Plaid's so subsequent syncs dedupe normally,
 * and marks it cleared when Plaid reports it posted. The row's amount, date,
 * payee, memo, allocations, approval, and transfer linkage
 * (`transfer_account_id`) are deliberately left untouched so the user's
 * categorization survives the migration.
 */
async function adoptTransaction(
  client: SupabaseClient,
  id: string,
  plaidImportedId: string,
  clearedAt: string | null,
): Promise<void> {
  const update: Record<string, unknown> = { imported_id: plaidImportedId };
  // Only ever move a row toward "cleared"; never un-clear one Plaid reports pending.
  if (clearedAt) update.cleared_at = clearedAt;

  const { error } = await client.from("transactions").update(update).eq("id", id);
  if (error) throw new Error(error.message);
}

/**
 * Retires an earlier connection's transaction IDs in an account about to be
 * attached to a new one (see loadAdoptionCandidates and the
 * plaid_retire_imported_ids migration).
 */
async function retirePlaidImportedIds(client: SupabaseClient, accountId: string): Promise<void> {
  const { error } = await client.rpc("plaid_retire_imported_ids", { p_account_id: accountId });
  if (error) throw new Error(error.message);
}

async function importedIdExists(
  client: SupabaseClient,
  accountId: string,
  importedId: string,
): Promise<boolean> {
  const { data, error } = await client
    .from("transactions")
    .select("id")
    .eq("account_id", accountId)
    .eq("imported_id", importedId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return !!data;
}

async function resolveAccountMap(
  client: SupabaseClient,
  plaidItemId: string,
): Promise<Map<string, string>> {
  const { data, error } = await client
    .from("accounts")
    .select("id, plaid_account_id")
    .eq("plaid_item_id", plaidItemId)
    .not("plaid_account_id", "is", null);

  if (error) throw new Error(error.message);

  const map = new Map<string, string>();
  for (const row of data ?? []) {
    map.set(row.plaid_account_id as string, row.id as string);
  }
  return map;
}

async function ensureAccountExists(
  client: SupabaseClient,
  plaidAccount: AccountBase,
  plaidItemId: string,
  planId: string,
  accountMap: Map<string, string>,
): Promise<string> {
  const existing = accountMap.get(plaidAccount.account_id);
  if (existing) return existing;

  const type: AccountType = plaidAccountTypeToCrest(
    plaidAccount.type,
    plaidAccount.subtype,
  );

  let paymentCategoryId: string | null = null;
  if (type === "credit") {
    const { data: existing } = await client
      .from("category_groups")
      .select("id")
      .eq("name", "Credit Cards")
      .maybeSingle();

    let groupId: string;
    if (existing) {
      groupId = existing.id as string;
    } else {
      const { data: newGroup, error: gErr } = await client
        .from("category_groups")
        .insert({
          name: "Credit Cards",
          budget_mode: "category",
          plan_id: planId,
        })
        .select("id")
        .single();
      if (gErr) throw new Error(gErr.message);
      groupId = (newGroup as { id: string }).id;
    }

    const catName = `${plaidAccount.name ?? "Card"} Payment`;
    const { data: cat, error: cErr } = await client
      .from("categories")
      .insert({ name: catName, group_id: groupId })
      .select("id")
      .single();
    if (cErr) throw new Error(cErr.message);
    paymentCategoryId = (cat as { id: string }).id;
  }

  const account = await createAccount(client, {
    planId,
    name: plaidAccount.name ?? plaidAccount.official_name ?? "Linked Account",
    type,
    paymentCategoryId,
    isLinked: true,
  });

  await client
    .from("accounts")
    .update({
      plaid_item_id: plaidItemId,
      plaid_account_id: plaidAccount.account_id,
    })
    .eq("id", account.id);

  accountMap.set(plaidAccount.account_id, account.id);
  return account.id;
}

export async function syncItem(
  client: SupabaseClient,
  item: PlaidItemRow,
): Promise<SyncResult> {
  const plaid = createPlaidClient();
  let cursor = item.transactions_cursor ?? undefined;
  let hasMore = true;

  const allAdded: Transaction[] = [];
  const allModified: Transaction[] = [];
  const allRemoved: RemovedTransaction[] = [];
  let syncAccounts: AccountBase[] = [];

  while (hasMore) {
    const response = await plaid.transactionsSync({
      access_token: item.access_token,
      cursor,
      count: 500,
    });
    const data = response.data;

    allAdded.push(...data.added);
    allModified.push(...data.modified);
    allRemoved.push(...data.removed);
    if (data.accounts.length > 0) {
      syncAccounts = data.accounts;
    }

    cursor = data.next_cursor;
    hasMore = data.has_more;
  }

  const accountMap = await resolveAccountMap(client, item.plaid_item_id);
  let accountsCreated = 0;

  // Plaid accounts the user opted out of tracking: skip creation entirely, which
  // also drops their transactions (the txn loop below ignores accounts absent
  // from accountMap) and their balance sync.
  const ignoredAccounts = new Set(item.ignored_account_ids ?? []);

  for (const plaidAccount of syncAccounts) {
    if (ignoredAccounts.has(plaidAccount.account_id)) continue;
    const before = accountMap.size;
    await ensureAccountExists(
      client,
      plaidAccount,
      item.plaid_item_id,
      item.plan_id,
      accountMap,
    );
    if (accountMap.size > before) accountsCreated++;
  }

  // Pool of YNAB-imported rows (per account) that an incoming Plaid txn can be
  // adopted onto instead of inserting a duplicate across the migration overlap.
  // Loaded once and consumed as matches are made, so one YNAB row is adopted at
  // most once per sync.
  const adoptionPools = await loadAdoptionCandidates(client, [
    ...new Set(accountMap.values()),
  ]);
  let adoptedCount = 0;

  // Every row this sync wrote, so categories can be suggested for them in one
  // batch at the end rather than one round trip per transaction.
  const writtenIds = new Set<string>();

  // Writes `txn` and reports whether it actually landed in the DB. A txn is
  // skipped (false) when its account isn't tracked (unmapped/ignored) or it's
  // a zero-amount entry — callers use this to count what was really written,
  // not Plaid's raw added/modified counts, which include every account on the
  // Item regardless of whether Crest tracks it.
  async function writeTxn(txn: Transaction): Promise<boolean> {
    const crestAccountId = accountMap.get(txn.account_id);
    if (!crestAccountId) return false;

    const input = plaidTxnToUpsertInput(txn, crestAccountId);
    if (input.amountCents === 0) return false;

    if (txn.pending_transaction_id) {
      const { data: pendingRow } = await client
        .from("transactions")
        .select("id, amount_cents, approved_at")
        .eq("account_id", crestAccountId)
        .eq("imported_id", txn.pending_transaction_id)
        .maybeSingle();

      if (pendingRow) {
        const amountChanged =
          (pendingRow.amount_cents as number) !== input.amountCents;

        await updateTransaction(client, {
          id: pendingRow.id as string,
          amountCents: input.amountCents,
          txnDate: input.txnDate,
          payee: input.payee,
          memo: input.memo ?? null,
          clearedAt: input.clearedAt ?? null,
          // Only strip approval if the amount changed — existing
          // allocations won't sum correctly with a different total.
          ...(amountChanged
            ? { approvedAt: null, allocations: [] }
            : {}),
        });

        // Swap imported_id from the pending transaction_id to the
        // posted one so future syncs deduplicate correctly.
        await client
          .from("transactions")
          .update({ imported_id: input.importedId })
          .eq("id", pendingRow.id as string);

        writtenIds.add(pendingRow.id as string);
        return true;
      }
    }

    // Overlap with rows Crest already has under other IDs (a YNAB import, manual
    // entries, or a disconnected Plaid connection): adopt a match rather than
    // inserting a duplicate. An exact ID match always wins, though — this txn
    // may already be in the DB from an earlier attempt at this sync, and
    // adopting a different row onto the same ID would duplicate it. (Checked
    // only once a candidate matches, to keep the common path to one query.)
    const pool = adoptionPools.get(crestAccountId);
    if (pool && pool.length > 0) {
      const matchIdx = selectAdoptionMatch(
        { amountCents: input.amountCents, txnDate: input.txnDate },
        pool,
      );
      if (
        matchIdx >= 0 &&
        !(await importedIdExists(client, crestAccountId, input.importedId))
      ) {
        await adoptTransaction(
          client,
          pool[matchIdx].id,
          input.importedId,
          input.clearedAt ?? null,
        );
        writtenIds.add(pool[matchIdx].id);
        pool.splice(matchIdx, 1);
        adoptedCount++;
        return true;
      }
    }

    const { transaction } = await upsertTransaction(client, input);
    writtenIds.add(transaction.id);
    return true;
  }

  // One bad row must not stop the rest of the batch from being written, but it
  // also must not be skipped past: Plaid never resends rows behind a saved
  // cursor, so advancing it would silently drop (or leave stale) the failed
  // transactions. Failures are collected, the cursor is held back below, and the
  // sync throws once everything else is done so the batch is retried and the
  // failure is surfaced (webhook 500 / manual sync error) instead of swallowed.
  const failures: { kind: string; plaidTransactionId: string; error: unknown }[] = [];

  async function writeAll(kind: string, txns: Transaction[]): Promise<number> {
    let written = 0;
    for (const txn of txns) {
      try {
        if (await writeTxn(txn)) written++;
      } catch (error) {
        failures.push({ kind, plaidTransactionId: txn.transaction_id, error });
      }
    }
    return written;
  }

  const writtenAddedCount = await writeAll("added", allAdded);
  const writtenModifiedCount = await writeAll("modified", allModified);

  for (const removed of allRemoved) {
    if (!removed.transaction_id) continue;
    try {
      const { data: row } = await client
        .from("transactions")
        .select("id")
        .eq("imported_id", removed.transaction_id)
        .maybeSingle();
      if (row) {
        await deleteTransaction(client, row.id as string);
      }
    } catch (error) {
      failures.push({ kind: "removed", plaidTransactionId: removed.transaction_id, error });
    }
  }

  // Suggest categories for what this sync wrote (rules first, then payee
  // history). The rows stay unapproved; the user still approves each one.
  // Only rows still open to a suggestion are touched — the DB function skips
  // approved and user-categorized rows, and anything removed above. A failure
  // here must not block the cursor save below, or every later sync would
  // re-fetch the same batch and fail the same way.
  try {
    await applyCategorySuggestions(client, [...writtenIds]);
  } catch (e) {
    console.error("[plaid sync] category suggestions failed", e);
  }

  for (const plaidAccount of syncAccounts) {
    const crestAccountId = accountMap.get(plaidAccount.account_id);
    if (!crestAccountId) continue;
    const balanceCents = plaidBalanceToBalanceCents(plaidAccount);
    await syncBankClearedBalance(client, crestAccountId, balanceCents);
  }

  if (failures.length > 0) {
    for (const f of failures) {
      console.error(
        `[plaid sync] ${f.kind} failed for item ${item.plaid_item_id}, transaction ${f.plaidTransactionId}`,
        f.error,
      );
    }
    // Cursor deliberately not saved: the next sync re-fetches this page.
    const first = failures[0].error;
    throw new Error(
      `${failures.length} transaction(s) failed to sync for item ${item.plaid_item_id}; cursor not advanced: ${
        first instanceof Error ? first.message : String(first)
      }`,
    );
  }

  const { error: cursorError } = await client
    .from("plaid_items")
    .update({
      transactions_cursor: cursor,
      updated_at: new Date().toISOString(),
    })
    .eq("id", item.id);
  if (cursorError) throw new Error(cursorError.message);

  return {
    addedCount: writtenAddedCount,
    modifiedCount: writtenModifiedCount,
    removedCount: allRemoved.length,
    accountsCreated,
    adoptedCount,
  };
}
