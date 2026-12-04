import { describe, expect, it } from "vitest";
import { planApproval, type PendingRow } from "./approvals";

const GROCERIES = "11111111-1111-4111-8111-111111111111";
const DINING = "22222222-2222-4222-8222-222222222222";
const HIDDEN = "33333333-3333-4333-8333-333333333333";
const valid = new Set([GROCERIES, DINING]);

const row = (over: Partial<PendingRow> = {}): PendingRow => ({
  id: "t1",
  amount_cents: -5000,
  approved_at: null,
  on_budget: true,
  allocations: [],
  ...over,
});

describe("planApproval", () => {
  it("puts the whole signed amount in one category", () => {
    expect(planApproval({ transaction_id: "t1", category_id: GROCERIES }, row(), valid)).toEqual({
      ok: true,
      allocations: [{ categoryId: GROCERIES, amountCents: -5000 }],
    });
  });

  it("applies the transaction's sign to split magnitudes", () => {
    expect(
      planApproval(
        {
          transaction_id: "t1",
          splits: [
            { category_id: GROCERIES, amount_cents: 3000 },
            { category_id: DINING, amount_cents: 2000 },
          ],
        },
        row(),
        valid,
      ),
    ).toEqual({
      ok: true,
      allocations: [
        { categoryId: GROCERIES, amountCents: -3000 },
        { categoryId: DINING, amountCents: -2000 },
      ],
    });
  });

  it("keeps positive amounts positive for inflows", () => {
    expect(planApproval({ transaction_id: "t1", category_id: GROCERIES }, row({ amount_cents: 1200 }), valid)).toEqual({
      ok: true,
      allocations: [{ categoryId: GROCERIES, amountCents: 1200 }],
    });
  });

  it("refuses splits that don't add up", () => {
    const plan = planApproval(
      {
        transaction_id: "t1",
        splits: [
          { category_id: GROCERIES, amount_cents: 3000 },
          { category_id: DINING, amount_cents: 1000 },
        ],
      },
      row(),
      valid,
    );
    expect(plan).toEqual({ ok: false, error: expect.stringContaining("add up to 5000 cents") });
  });

  it("refuses one-line splits, repeated categories and both forms at once", () => {
    expect(planApproval({ transaction_id: "t1", splits: [{ category_id: GROCERIES, amount_cents: 5000 }] }, row(), valid).ok).toBe(false);
    expect(
      planApproval(
        {
          transaction_id: "t1",
          splits: [
            { category_id: GROCERIES, amount_cents: 2500 },
            { category_id: GROCERIES, amount_cents: 2500 },
          ],
        },
        row(),
        valid,
      ).ok,
    ).toBe(false);
    expect(
      planApproval(
        { transaction_id: "t1", category_id: GROCERIES, splits: [{ category_id: DINING, amount_cents: 5000 }] },
        row(),
        valid,
      ).ok,
    ).toBe(false);
  });

  it("refuses unknown or hidden categories", () => {
    expect(planApproval({ transaction_id: "t1", category_id: HIDDEN }, row(), valid)).toEqual({
      ok: false,
      error: "Unknown or hidden category_id.",
    });
  });

  it("never touches an approved transaction", () => {
    expect(
      planApproval({ transaction_id: "t1", category_id: GROCERIES }, row({ approved_at: "2026-12-01T00:00:00Z" }), valid),
    ).toEqual({ ok: false, error: "Already approved; left unchanged." });
  });

  it("refuses missing and tracking-account transactions", () => {
    expect(planApproval({ transaction_id: "t1", category_id: GROCERIES }, undefined, valid).ok).toBe(false);
    expect(planApproval({ transaction_id: "t1", category_id: GROCERIES }, row({ on_budget: false }), valid).ok).toBe(false);
  });

  it("keeps a filled-in category when none is given", () => {
    const allocations = [{ categoryId: DINING, amountCents: -5000 }];
    expect(planApproval({ transaction_id: "t1" }, row({ allocations }), valid)).toEqual({ ok: true, allocations });
  });

  it("refuses to approve with no category at all", () => {
    expect(planApproval({ transaction_id: "t1" }, row(), valid).ok).toBe(false);
    // Partial allocations don't cover the amount either.
    expect(
      planApproval({ transaction_id: "t1" }, row({ allocations: [{ categoryId: DINING, amountCents: -1000 }] }), valid).ok,
    ).toBe(false);
  });
});
