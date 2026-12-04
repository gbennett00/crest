import type { SupabaseClient } from "@supabase/supabase-js";
import { LedgerError, updateTransaction } from "@/lib/ledger";
import { splitProblem, toAllocations, type SplitLine } from "@/lib/budget/split";
import { loadCategoryOptions } from "@/lib/budget/category-options";

/** One approval as the approve_transactions tool receives it. */
export type ApprovalRequest = {
  transaction_id: string;
  /** The whole amount goes to this category. */
  category_id?: string;
  /** Or split it: positive cents per category, adding up to the amount. */
  splits?: { category_id: string; amount_cents: number }[];
};

export type PendingRow = {
  id: string;
  amount_cents: number;
  approved_at: string | null;
  on_budget: boolean;
  allocations: { categoryId: string; amountCents: number }[];
};

export type ApprovalPlan =
  | { ok: true; allocations: { categoryId: string; amountCents: number }[] }
  | { ok: false; error: string };

/**
 * Pure rules for one approval, mirroring the app's approve drawer: refuse a
 * transaction that is no longer pending (never overwrite categories it was
 * approved with elsewhere), take one category or a split that adds up, and
 * with neither, keep a category the app already filled in.
 */
export function planApproval(
  request: ApprovalRequest,
  row: PendingRow | undefined,
  validCategoryIds: ReadonlySet<string>,
): ApprovalPlan {
  if (!row) return { ok: false, error: "Transaction not found." };
  if (row.approved_at) return { ok: false, error: "Already approved; left unchanged." };
  if (!row.on_budget) {
    return { ok: false, error: "Tracking-account transactions aren't categorized; approve it in the app." };
  }
  const hasSplits = (request.splits?.length ?? 0) > 0;
  if (request.category_id && hasSplits) {
    return { ok: false, error: "Give either category_id or splits, not both." };
  }

  if (request.category_id) {
    if (!validCategoryIds.has(request.category_id)) return { ok: false, error: "Unknown or hidden category_id." };
    return { ok: true, allocations: [{ categoryId: request.category_id, amountCents: row.amount_cents }] };
  }

  if (hasSplits) {
    const lines: SplitLine[] = request.splits!.map((s) => ({ categoryId: s.category_id, amountCents: s.amount_cents }));
    if (lines.some((l) => !validCategoryIds.has(l.categoryId))) {
      return { ok: false, error: "A split uses an unknown or hidden category_id." };
    }
    if (new Set(lines.map((l) => l.categoryId)).size !== lines.length) {
      return { ok: false, error: "Each category can only appear once in a split." };
    }
    if (lines.some((l) => !Number.isInteger(l.amountCents))) {
      return { ok: false, error: "Split amounts must be whole cents." };
    }
    switch (splitProblem(Math.abs(row.amount_cents), lines)) {
      case "too_few":
        return { ok: false, error: "A split needs at least two categories (use category_id for one)." };
      case "zero_amount":
        return { ok: false, error: "Every split amount must be positive cents." };
      case "short":
      case "over":
        return {
          ok: false,
          error: `Splits must add up to ${Math.abs(row.amount_cents)} cents (the transaction's amount, as a positive number).`,
        };
    }
    return { ok: true, allocations: toAllocations(lines, row.amount_cents) };
  }

  const sum = row.allocations.reduce((s, a) => s + a.amountCents, 0);
  if (row.allocations.length > 0 && sum === row.amount_cents) {
    return { ok: true, allocations: row.allocations };
  }
  return { ok: false, error: "No category given and none filled in; pass category_id or splits." };
}

export type ApprovalOutcome = { transaction_id: string; approved: boolean; error?: string };

/** Approves each request independently; one failure doesn't stop the rest. */
export async function approveTransactions(
  client: SupabaseClient,
  requests: ApprovalRequest[],
): Promise<ApprovalOutcome[]> {
  const ids = [...new Set(requests.map((r) => r.transaction_id))];
  const [txnRes, categories] = await Promise.all([
    client
      .from("transactions")
      .select("id, amount_cents, approved_at, accounts!account_id(on_budget), transaction_allocations(category_id, amount_cents)")
      .in("id", ids),
    loadCategoryOptions(client),
  ]);
  if (txnRes.error) throw new Error(txnRes.error.message);

  type Raw = {
    id: string;
    amount_cents: number;
    approved_at: string | null;
    accounts: { on_budget: boolean } | null;
    transaction_allocations: { category_id: string; amount_cents: number }[] | null;
  };
  const rows = new Map<string, PendingRow>(
    ((txnRes.data ?? []) as unknown as Raw[]).map((r) => [
      r.id,
      {
        id: r.id,
        amount_cents: r.amount_cents,
        approved_at: r.approved_at,
        on_budget: r.accounts?.on_budget ?? true,
        allocations: (r.transaction_allocations ?? []).map((a) => ({
          categoryId: a.category_id,
          amountCents: a.amount_cents,
        })),
      },
    ]),
  );
  const validCategoryIds = new Set(categories.map((c) => c.id));
  const now = new Date().toISOString();

  const outcomes: ApprovalOutcome[] = [];
  for (const request of requests) {
    const plan = planApproval(request, rows.get(request.transaction_id), validCategoryIds);
    if (!plan.ok) {
      outcomes.push({ transaction_id: request.transaction_id, approved: false, error: plan.error });
      continue;
    }
    try {
      await updateTransaction(client, { id: request.transaction_id, approvedAt: now, allocations: plan.allocations });
      // A repeated id in one call must not approve twice.
      rows.get(request.transaction_id)!.approved_at = now;
      outcomes.push({ transaction_id: request.transaction_id, approved: true });
    } catch (e) {
      const message = e instanceof LedgerError || e instanceof Error ? e.message : "Failed to approve.";
      outcomes.push({ transaction_id: request.transaction_id, approved: false, error: message });
    }
  }
  return outcomes;
}
