import { describe, expect, it } from "vitest";
import { formatSchema } from "./schema";

describe("formatSchema", () => {
  it("lists tables, views and enums", () => {
    expect(
      formatSchema(
        [
          { table_name: "accounts", table_type: "BASE TABLE", columns: "id uuid, name text" },
          { table_name: "account_balances", table_type: "VIEW", columns: "account_id uuid" },
        ],
        [{ name: "account_type", labels: "checking, savings" }],
      ),
    ).toBe(
      "table accounts(id uuid, name text)\nview account_balances(account_id uuid)\nenum account_type: checking, savings",
    );
  });
});
