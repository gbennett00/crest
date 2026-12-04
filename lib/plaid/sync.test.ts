import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

const mocks = vi.hoisted(() => ({
  transactionsSync: vi.fn(),
  upsertTransaction: vi.fn(),
}));

vi.mock("./client", () => ({
  createPlaidClient: () => ({ transactionsSync: mocks.transactionsSync }),
}));

vi.mock("@/lib/ledger", () => ({
  RECONCILIATION_ADJUSTMENT_PAYEE: "Reconciliation Adjustment",
  applyCategorySuggestions: vi.fn().mockResolvedValue(undefined),
  upsertTransaction: mocks.upsertTransaction,
  updateTransaction: vi.fn(),
  deleteTransaction: vi.fn(),
  syncBankClearedBalance: vi.fn().mockResolvedValue(undefined),
  createAccount: vi.fn(),
}));

import { attachExistingAccountToPlaid, syncItem } from "./sync";

const ITEM = {
  id: "item-row-1",
  plan_id: "plan-1",
  plaid_item_id: "plaid-item-1",
  access_token: "access-token",
  transactions_cursor: "cursor-old",
  ignored_account_ids: null,
};

function plaidTxn(id: string, amount: number) {
  return {
    transaction_id: id,
    account_id: "plaid-acct-1",
    amount,
    date: "2026-10-07",
    authorized_date: null,
    name: "Target",
    merchant_name: "Target",
    pending: false,
    pending_transaction_id: null,
  };
}

type Row = Record<string, unknown>;

// A small fake of the Supabase query builder: each awaited chain resolves to
// the table's canned rows, narrowed by any .eq() filters and by the one .or()
// filter sync uses (null, csv: or plaid-prev: imported_id). .maybeSingle()/.single() return
// the first match. Every .update() is recorded with its .eq() filters so tests
// can assert on cursor saves and adoptions.
function makeClient(tables: { transactions?: Row[] } = {}) {
  const updates: { table: string; arg: Record<string, unknown>; filters: [string, unknown][] }[] =
    [];
  const rowsFor = (table: string): Row[] =>
    table === "accounts"
      ? [{ id: "acct-1", plaid_account_id: "plaid-acct-1" }]
      : table === "transactions"
        ? (tables.transactions ?? [])
        : [];

  const calls: string[] = [];
  const client = {
    rpc(fn: string, args: Record<string, unknown>) {
      calls.push(`rpc:${fn}:${JSON.stringify(args)}`);
      return Promise.resolve({ data: 0, error: null });
    },
    from(table: string) {
      const filters: [string, unknown][] = [];
      const minimums: [string, string][] = [];
      let adoptableOnly = false;
      let single = false;
      let update: { arg: Record<string, unknown> } | null = null;

      const resolveRows = () => {
        let rows = rowsFor(table).filter(
          (r) =>
            filters.every(([col, val]) => !(col in r) || r[col] === val) &&
            minimums.every(([col, min]) => !(col in r) || String(r[col]) >= min),
        );
        if (adoptableOnly) {
          rows = rows.filter((r) => {
            const id = r.imported_id as string | null;
            return id === null || id.startsWith("csv:") || id.startsWith("plaid-prev:");
          });
        }
        return rows;
      };

      const builder: Record<string, unknown> = new Proxy({} as Record<string, unknown>, {
        get(_, prop) {
          if (prop === "then") {
            return (resolve: (v: unknown) => void) => {
              if (update) {
                calls.push(`update:${table}`);
                updates.push({ table, arg: update.arg, filters: [...filters] });
                return resolve({ data: null, error: null });
              }
              const rows = resolveRows();
              resolve({ data: single ? (rows[0] ?? null) : rows, error: null });
            };
          }
          if (prop === "update") {
            return (arg: Record<string, unknown>) => {
              update = { arg };
              return builder;
            };
          }
          if (prop === "eq") {
            return (col: string, val: unknown) => {
              filters.push([col, val]);
              return builder;
            };
          }
          if (prop === "gte") {
            return (col: string, min: string) => {
              minimums.push([col, min]);
              return builder;
            };
          }
          if (prop === "or") {
            return (expr: string) => {
              if (
                expr ===
                "imported_id.is.null,imported_id.like.csv:*,imported_id.like.plaid-prev:*"
              ) {
                adoptableOnly = true;
              }
              return builder;
            };
          }
          if (prop === "maybeSingle" || prop === "single") {
            return () => {
              single = true;
              return builder;
            };
          }
          return () => builder;
        },
      });
      return builder;
    },
  } as unknown as SupabaseClient;
  return { client, updates, calls };
}

function syncPage(added: ReturnType<typeof plaidTxn>[]) {
  mocks.transactionsSync.mockResolvedValue({
    data: {
      added,
      modified: [],
      removed: [],
      accounts: [],
      next_cursor: "cursor-new",
      has_more: false,
    },
  });
}

type Updates = ReturnType<typeof makeClient>["updates"];

const cursorSaves = (updates: Updates) =>
  updates.filter((u) => u.table === "plaid_items" && "transactions_cursor" in u.arg);

describe("syncItem — cursor handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.upsertTransaction.mockResolvedValue({ transaction: { id: "txn-x" } });
  });

  it("saves the new cursor when every transaction is written", async () => {
    syncPage([plaidTxn("t1", 12.34), plaidTxn("t2", 5.0)]);
    const { client, updates } = makeClient();

    const result = await syncItem(client, ITEM);

    expect(result.addedCount).toBe(2);
    const saves = cursorSaves(updates);
    expect(saves).toHaveLength(1);
    expect(saves[0].arg.transactions_cursor).toBe("cursor-new");
  });

  it("writes the rest of the batch but holds the cursor back and throws when a row fails", async () => {
    syncPage([plaidTxn("t1", 12.34), plaidTxn("bad", 51.26), plaidTxn("t3", 5.0)]);
    mocks.upsertTransaction.mockImplementation(async (_c: unknown, input: { importedId: string }) => {
      if (input.importedId === "bad") throw new Error("split_sum_mismatch");
      return { transaction: { id: `txn-${input.importedId}` } };
    });
    const { client, updates } = makeClient();

    await expect(syncItem(client, ITEM)).rejects.toThrow(
      /1 transaction\(s\) failed to sync.*cursor not advanced.*split_sum_mismatch/,
    );

    // Rows on both sides of the failure were still attempted.
    expect(mocks.upsertTransaction).toHaveBeenCalledTimes(3);
    // The cursor must not move past the failed row, or Plaid never resends it.
    expect(cursorSaves(updates)).toHaveLength(0);
  });
});

// Plaid reports outflows as positive amounts; Crest stores them negative.
function existingRow(
  id: string,
  importedId: string | null,
  amountCents = -1234,
  txnDate = "2026-10-07",
): Row {
  return {
    id,
    account_id: "acct-1",
    amount_cents: amountCents,
    txn_date: txnDate,
    imported_id: importedId,
    payee: "Target",
    transfer_account_id: null,
  };
}

const adoptions = (updates: Updates) =>
  updates.filter((u) => u.table === "transactions" && "imported_id" in u.arg);

describe("syncItem — matching existing rows", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.upsertTransaction.mockResolvedValue({ transaction: { id: "txn-new" } });
  });

  it("adopts a row left by a disconnected connection, on whichever sync brings it", async () => {
    // Disconnect + relink: same bank account, but Plaid issued new IDs. The
    // history can arrive after the first sync, so this runs with a cursor set.
    syncPage([plaidTxn("new-id", 12.34)]);
    const { client, updates } = makeClient({
      transactions: [existingRow("row-1", "plaid-prev:old-connection-id")],
    });

    const result = await syncItem(client, ITEM);

    expect(result.adoptedCount).toBe(1);
    expect(mocks.upsertTransaction).not.toHaveBeenCalled();
    expect(adoptions(updates)).toEqual([
      expect.objectContaining({
        arg: expect.objectContaining({ imported_id: "new-id" }),
        filters: [["id", "row-1"]],
      }),
    ]);
  });

  it("never fuzzy-matches the current connection's rows", async () => {
    // Two real $12.34 purchases: the second must not be merged into the first.
    syncPage([plaidTxn("second-purchase", 12.34)]);
    const { client, updates } = makeClient({
      transactions: [existingRow("row-1", "first-purchase")],
    });

    const result = await syncItem(client, ITEM);

    expect(result.adoptedCount).toBe(0);
    expect(adoptions(updates)).toHaveLength(0);
    expect(mocks.upsertTransaction).toHaveBeenCalledTimes(1);
  });

  it("on a retried sync, an exact ID match wins over adopting a YNAB row", async () => {
    // A retry after a failure re-fetches the batch: "t1" was written last time,
    // and a YNAB row with the same amount must not also take the "t1" ID.
    syncPage([plaidTxn("t1", 12.34)]);
    const { client, updates } = makeClient({
      transactions: [existingRow("written-earlier", "t1"), existingRow("ynab-row", "csv:abc")],
    });

    await syncItem(client, ITEM);

    expect(adoptions(updates)).toHaveLength(0);
    expect(mocks.upsertTransaction).toHaveBeenCalledTimes(1);
  });

  it("on a retried sync, an exact ID match wins over adopting a retired row", async () => {
    syncPage([plaidTxn("new-id", 12.34)]);
    const { client, updates } = makeClient({
      transactions: [
        existingRow("written-earlier", "new-id"),
        existingRow("row-old", "plaid-prev:old-id"),
      ],
    });

    const result = await syncItem(client, ITEM);

    expect(result.adoptedCount).toBe(0);
    expect(adoptions(updates)).toHaveLength(0);
    expect(mocks.upsertTransaction).toHaveBeenCalledWith(
      client,
      expect.objectContaining({ importedId: "new-id" }),
    );
  });

  it("only loads candidates recent enough to match a relinked history", async () => {
    // The cutoff is days_requested (90) + the 4-day match window + 7 days slack
    // = 101 days before now: 2026-08-06 for a sync on 2026-11-15.
    vi.useFakeTimers({ now: new Date("2026-11-15T12:00:00Z"), toFake: ["Date"] });
    try {
      const oldTxn = { ...plaidTxn("new-old", 12.34), date: "2026-08-05" };
      const edgeTxn = { ...plaidTxn("new-edge", 56.78), date: "2026-08-06" };
      syncPage([oldTxn, edgeTxn]);
      const { client, updates } = makeClient({
        transactions: [
          existingRow("too-old", "plaid-prev:a", -1234, "2026-08-05"),
          existingRow("at-cutoff", "plaid-prev:b", -5678, "2026-08-06"),
        ],
      });

      await syncItem(client, ITEM);

      expect(adoptions(updates).map((u) => u.filters)).toEqual([[["id", "at-cutoff"]]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never adopts the opening balance line", async () => {
    syncPage([plaidTxn("new-id", 12.34)]);
    const { client, updates } = makeClient({
      transactions: [existingRow("opening", "crest:opening_balance")],
    });

    await syncItem(client, ITEM);

    expect(adoptions(updates)).toHaveLength(0);
  });
});

describe("attachExistingAccountToPlaid", () => {
  it("retires the account's earlier Plaid IDs before linking it to the new connection", async () => {
    const { client, calls } = makeClient();

    await attachExistingAccountToPlaid(client, "acct-1", "new-item", "new-plaid-acct");

    expect(calls).toEqual([
      'rpc:plaid_retire_imported_ids:{"p_account_id":"acct-1"}',
      "update:accounts",
    ]);
  });
});
