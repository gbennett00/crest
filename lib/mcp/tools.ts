import type { SupabaseClient } from "@supabase/supabase-js";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { loadCategoryOptions } from "@/lib/budget/category-options";
import { approveTransactions } from "./approvals";
import { loadUnapprovedTransactions } from "./pending";
import { DOMAIN_NOTES, loadSchemaDescription, type RunSql, type SqlResult } from "./schema";

export const SERVER_INSTRUCTIONS = `Crest is the user's zero-based budgeting app (like YNAB). These tools act as the signed-in user on their current budget.

Approving transactions: call list_unapproved_transactions (it includes suggested categories from the user's history), use list_categories for other options, and propose a category for each one. Unless the user has told you to go ahead without checking, show your proposals and wait for their confirmation before calling approve_transactions. Inflows such as paychecks normally go to "Ready to Assign".

Questions about the budget: call get_schema once, then run_sql. run_sql is read-only; never try to change data with it.`;

const MAX_SQL_ROWS = 200;

function json(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

function errorResult(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

/** Every query runs through ai_readonly_query: read-only, RLS-scoped, secrets refused. */
export function readOnlySql(client: SupabaseClient): RunSql {
  return async (sql, maxRows) => {
    const { data, error } = await client.rpc("ai_readonly_query", { p_sql: sql, p_max_rows: maxRows });
    if (error) throw new Error(error.message);
    return data as SqlResult;
  };
}

/**
 * Registers Crest's tools on an MCP server. `client` is a Supabase client
 * authenticated as the caller, so row-level security scopes every read and
 * write to their active plan. `onWrite` runs after approvals change data.
 */
export function registerCrestTools(server: McpServer, client: SupabaseClient, onWrite: () => void = () => {}) {
  const runSql = readOnlySql(client);

  server.registerTool(
    "list_categories",
    {
      title: "List categories",
      description:
        "The budget's categories (id, name, group) in the order the app shows them. Ready to Assign is the income category for inflows. Hidden categories are left out.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const options = await loadCategoryOptions(client);
      return json(options.map((c) => ({ id: c.id, name: c.name, group: c.groupName })));
    },
  );

  server.registerTool(
    "list_unapproved_transactions",
    {
      title: "List transactions to approve",
      description:
        "Transactions waiting for approval, oldest first. Amounts are signed cents (negative = spending, positive = inflow). " +
        "`current` is a category already filled in by a rule or payee history; `suggested_categories` are best guesses, best first. " +
        "`total` is how many are pending in all.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(200).optional().describe("How many to return (default 50)."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ limit }) => json(await loadUnapprovedTransactions(client, limit ?? 50)),
  );

  server.registerTool(
    "approve_transactions",
    {
      title: "Approve transactions",
      description:
        "Approve pending transactions, each with a category. Give category_id to put the whole amount in one category, " +
        "or splits (positive cents per category, adding up to the transaction's amount ignoring sign) to divide it. " +
        "With neither, the category already filled in is kept. Already-approved transactions are never changed. " +
        "Each approval succeeds or fails on its own; check every result.",
      inputSchema: z.object({
        approvals: z
          .array(
            z.object({
              transaction_id: z.string().uuid(),
              category_id: z.string().uuid().optional(),
              splits: z
                .array(z.object({ category_id: z.string().uuid(), amount_cents: z.number().int().positive() }))
                .optional(),
            }),
          )
          .min(1)
          .max(100),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ approvals }) => {
      const results = await approveTransactions(client, approvals);
      if (results.some((r) => r.approved)) onWrite();
      return json({
        approved: results.filter((r) => r.approved).length,
        failed: results.filter((r) => !r.approved).length,
        results,
      });
    },
  );

  server.registerTool(
    "get_schema",
    {
      title: "Get database schema",
      description: "How the budget's data works plus every readable table, view and column. Call before writing SQL.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const schema = await loadSchemaDescription(runSql);
      return { content: [{ type: "text" as const, text: `${DOMAIN_NOTES}\n\nSchema (columns are "name type"):\n${schema}` }] };
    },
  );

  server.registerTool(
    "run_sql",
    {
      title: "Run read-only SQL",
      description:
        `Run one read-only PostgreSQL SELECT (or WITH ... SELECT, no semicolons) on the budget database. ` +
        `Returns up to ${MAX_SQL_ROWS} rows as JSON, so aggregate in SQL. Writes always fail. Show the user the SQL you ran when it helps them check the answer.`,
      inputSchema: z.object({ sql: z.string().min(1).describe("The PostgreSQL query.") }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ sql }) => {
      try {
        const result = await runSql(sql, MAX_SQL_ROWS);
        return json({ row_count: result.rows.length, truncated: result.truncated, rows: result.rows });
      } catch (e) {
        return errorResult((e as Error).message);
      }
    },
  );
}
