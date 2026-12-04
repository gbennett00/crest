import type { SupabaseClient } from "@supabase/supabase-js";
import { loadCategoryOptions } from "@/lib/budget/category-options";
import { loadPayeeHistory } from "@/lib/budget/load-home-view";
import { rankPayeeCategories, suggestionsFor } from "@/lib/budget/approval";
import type { CategoryOption } from "@/components/transactions/transaction-form";
import { formatCents } from "@/lib/format";

export type CategoryRef = { id: string; name: string; group: string };

export type UnapprovedTransaction = {
  id: string;
  date: string;
  payee: string;
  memo: string | null;
  /** Signed cents: negative = outflow (spending), positive = inflow. */
  amount_cents: number;
  amount: string;
  account: string;
  is_transfer: boolean;
  /** Categories already filled in (by a rule or payee history), if any. */
  current: { category: CategoryRef; amount_cents: number }[];
  /** Best guesses, best first: current category, payee history, Ready to Assign for inflows. */
  suggested_categories: CategoryRef[];
};

export function toCategoryRefs(options: CategoryOption[]): Map<string, CategoryRef> {
  return new Map(options.map((c) => [c.id, { id: c.id, name: c.name, group: c.groupName }]));
}

/** Pending transactions oldest first, with the same suggestions the app's approve drawer offers. */
export async function loadUnapprovedTransactions(
  client: SupabaseClient,
  limit: number,
): Promise<{ total: number; transactions: UnapprovedTransaction[] }> {
  type Raw = {
    id: string;
    payee: string | null;
    payee_key: string | null;
    memo: string | null;
    amount_cents: number;
    txn_date: string;
    transfer_account_id: string | null;
    accounts: { name: string; on_budget: boolean } | null;
    transaction_allocations: { category_id: string; amount_cents: number }[] | null;
  };

  const [pendingRes, options] = await Promise.all([
    client
      .from("transactions")
      .select(
        "id, payee, payee_key, memo, amount_cents, txn_date, transfer_account_id, accounts!account_id(name, on_budget), transaction_allocations(category_id, amount_cents)",
        { count: "exact" },
      )
      .is("approved_at", null)
      .order("txn_date", { ascending: true })
      .order("created_at", { ascending: true })
      .limit(limit),
    loadCategoryOptions(client),
  ]);
  if (pendingRes.error) throw new Error(pendingRes.error.message);
  const raw = (pendingRes.data ?? []) as unknown as Raw[];

  const refs = toCategoryRefs(options);
  const history = await loadPayeeHistory(client, raw.map((t) => t.payee_key));
  const ranked = rankPayeeCategories(history, new Set(refs.keys()));
  const rta = options.find((o) => o.groupName === "— Inflows —")?.id ?? null;

  const transactions = raw.map((t): UnapprovedTransaction => {
    const allocs = t.transaction_allocations ?? [];
    const single = allocs.length === 1 && refs.has(allocs[0].category_id) ? allocs[0].category_id : null;
    const suggestedIds = suggestionsFor(
      single,
      t.payee_key ? ranked.get(t.payee_key) : undefined,
      t.amount_cents > 0 && !t.transfer_account_id ? rta : null,
    );
    return {
      id: t.id,
      date: t.txn_date,
      payee: t.payee || "(no payee)",
      memo: t.memo,
      amount_cents: t.amount_cents,
      amount: formatCents(t.amount_cents),
      account: t.accounts?.name ?? "Unknown",
      is_transfer: !!t.transfer_account_id,
      current: allocs.map((a) => ({
        category: refs.get(a.category_id) ?? { id: a.category_id, name: "(hidden category)", group: "" },
        amount_cents: a.amount_cents,
      })),
      suggested_categories: suggestedIds.map((id) => refs.get(id)).filter((c): c is CategoryRef => !!c),
    };
  });

  return { total: pendingRes.count ?? transactions.length, transactions };
}
