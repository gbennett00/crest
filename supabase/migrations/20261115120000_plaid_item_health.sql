-- Connection health for Plaid Items.
--
-- Two different problems look the same from the transaction list ("nothing new
-- has come in"), and the UI must tell them apart:
--
--   * needs repair — the Item is in an error state (ITEM_LOGIN_REQUIRED, consent
--     about to expire, permission revoked). Only the user can fix it, through
--     Link update mode.
--   * delayed — the Item is healthy but Plaid hasn't managed to reach the bank
--     recently. It resolves on its own.
--
-- A quiet account with a healthy connection is neither: Plaid's
-- status.transactions.last_successful_update moves on every successful check
-- "regardless of whether any new data is available", so a recent value with
-- no new transactions just means nothing happened. These columns cache the
-- /item/get fields that drive that decision; the health state itself is
-- derived in code (lib/plaid/connection-health.ts), never stored.

ALTER TABLE plaid_items
  ADD COLUMN last_successful_update  timestamptz,
  ADD COLUMN last_failed_update      timestamptz,
  ADD COLUMN consent_expiration_time timestamptz,
  -- When a PENDING_DISCONNECT / PENDING_EXPIRATION webhook warned that access
  -- ends in ~7 days. Plaid sends it once, so it lives apart from `status`:
  -- error updates and LOGIN_REPAIRED must not erase it. Cleared by a repair, or
  -- when /item/get shows consent renewed well into the future.
  ADD COLUMN disconnect_warned_at    timestamptz,
  -- When /item/get was last called for this Item. NULL = never checked, so the
  -- staleness rule has nothing to go on yet.
  ADD COLUMN status_checked_at       timestamptz;

-- The old webhook handler stored PENDING_EXPIRATION as status 'login_required'.
-- That was a warning (the Item still worked), not a login error: move it to
-- disconnect_warned_at and put the Item back to 'good'.
UPDATE plaid_items
  SET disconnect_warned_at = updated_at, status = 'good'
  WHERE status = 'login_required';
UPDATE plaid_items SET status = 'error' WHERE status NOT IN ('good', 'error', 'revoked');

ALTER TABLE plaid_items
  ADD CONSTRAINT plaid_items_status_check
  CHECK (status IN ('good', 'error', 'revoked'));

-- ---------------------------------------------------------------------------
-- Retiring an earlier connection's transaction IDs on relink
-- ---------------------------------------------------------------------------
-- Plaid gives every new Item fresh transaction_ids, even for the same bank
-- account. When a bank is disconnected and linked again, the new connection's
-- history (up to days_requested) would otherwise duplicate every row the old
-- connection imported, since sync dedupes on (account_id, imported_id).
--
-- When an existing account is attached to a new connection, any plain Plaid
-- IDs in it must be from an earlier connection (it has no live one), so:
--
--   * pending (uncleared) rows are deleted, approved or not: the old
--     connection would have replaced or removed them, the new one re-reports
--     each as pending or posted, and a pending amount that changes on posting
--     (a tip) could never be matched, leaving a permanent duplicate. The cost
--     is that an approved pending charge comes back unapproved;
--   * every other Plaid row gets its imported_id prefixed with 'plaid-prev:'.
--     Sync treats those rows as adoptable by amount and date (like manual
--     entries and YNAB imports), and adopting one replaces its imported_id with
--     the new connection's ID, which also takes it out of the pool. The prefix
--     keeps (account_id, imported_id) unique.
--
-- Returns the number of rows retired. SECURITY INVOKER (the default): RLS
-- limits it to the caller's own plans.
CREATE FUNCTION plaid_retire_imported_ids(p_account_id uuid)
RETURNS integer
LANGUAGE sql
SET search_path = public
AS $$
  WITH dropped AS (
    DELETE FROM transactions t
    WHERE t.account_id = p_account_id
      AND t.imported_id IS NOT NULL
      AND t.imported_id NOT LIKE 'csv:%'
      AND t.imported_id NOT LIKE 'crest:%'
      AND t.imported_id NOT LIKE 'plaid-prev:%'
      AND t.cleared_at IS NULL
      AND t.transfer_account_id IS NULL
    RETURNING 1
  ), retired AS (
    UPDATE transactions t
    SET imported_id = 'plaid-prev:' || t.imported_id
    WHERE t.account_id = p_account_id
      AND t.imported_id IS NOT NULL
      AND t.imported_id NOT LIKE 'csv:%'
      AND t.imported_id NOT LIKE 'crest:%'
      AND t.imported_id NOT LIKE 'plaid-prev:%'
      -- Disjoint from the rows deleted above (both see the same snapshot).
      AND NOT (t.cleared_at IS NULL AND t.transfer_account_id IS NULL)
    RETURNING 1
  )
  SELECT count(*)::integer FROM retired;
$$;

GRANT EXECUTE ON FUNCTION plaid_retire_imported_ids(uuid) TO authenticated, service_role;
