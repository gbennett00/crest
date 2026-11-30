-- Plaid connection health (migration 20261115120000). Run with `supabase test db`.
BEGIN;
SELECT plan(8);

INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES
  ('40000000-0000-0000-0000-00000000000a', 'plaid-a@test.dev', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated'),
  ('40000000-0000-0000-0000-00000000000b', 'plaid-b@test.dev', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated');

CREATE TEMP TABLE fx (key text PRIMARY KEY, id uuid);
INSERT INTO fx VALUES
  ('plan_a', (SELECT plan_id FROM plan_members WHERE user_id = '40000000-0000-0000-0000-00000000000a')),
  ('plan_b', (SELECT plan_id FROM plan_members WHERE user_id = '40000000-0000-0000-0000-00000000000b'));

INSERT INTO plaid_items (plan_id, plaid_item_id, access_token)
VALUES ((SELECT id FROM fx WHERE key = 'plan_a'), 'item-a', 'access-a'),
       ((SELECT id FROM fx WHERE key = 'plan_b'), 'item-b', 'access-b');

WITH a AS (
  INSERT INTO accounts (name, type, is_linked, plaid_item_id, plaid_account_id, plan_id)
  VALUES ('Checking A', 'checking', true, 'item-a', 'acct-a', (SELECT id FROM fx WHERE key = 'plan_a'))
  RETURNING id
) INSERT INTO fx SELECT 'acct_a', id FROM a;
WITH a AS (
  INSERT INTO accounts (name, type, is_linked, plaid_item_id, plaid_account_id, plan_id)
  VALUES ('Checking B', 'checking', true, 'item-b', 'acct-b', (SELECT id FROM fx WHERE key = 'plan_b'))
  RETURNING id
) INSERT INTO fx SELECT 'acct_b', id FROM a;

INSERT INTO transactions (account_id, amount_cents, txn_date, payee, imported_id) VALUES
  ((SELECT id FROM fx WHERE key = 'acct_a'), -1234, '2026-11-01', 'Target', 'plaid-txn-1'),
  ((SELECT id FROM fx WHERE key = 'acct_a'), -500, '2026-11-02', 'Coffee', 'csv:abc'),
  ((SELECT id FROM fx WHERE key = 'acct_a'), 10000, '2026-09-01', 'Opening', 'crest:opening_balance'),
  ((SELECT id FROM fx WHERE key = 'acct_a'), -700, '2026-11-03', 'Manual', NULL),
  ((SELECT id FROM fx WHERE key = 'acct_a'), -900, '2026-10-01', 'Older', 'plaid-prev:already'),
  ((SELECT id FROM fx WHERE key = 'acct_b'), -1234, '2026-11-01', 'Target', 'plaid-txn-b');

CREATE FUNCTION pg_temp.act_as(p_user uuid, p_email text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', p_user, 'role', 'authenticated', 'email', p_email)::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
END $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO authenticated;

SELECT throws_ok(
  $$INSERT INTO plaid_items (plan_id, plaid_item_id, access_token, status)
    VALUES ((SELECT id FROM fx WHERE key = 'plan_a'), 'item-bad', 'x', 'login_required')$$,
  '23514', NULL, 'the old login_required status is rejected');

-- Another plan's member can't retire this plan's IDs (RLS).
SELECT pg_temp.act_as('40000000-0000-0000-0000-00000000000b', 'plaid-b@test.dev');
SELECT is(plaid_retire_imported_ids('item-a'), 0, 'RLS: a non-member retires nothing');
RESET ROLE;

SELECT pg_temp.act_as('40000000-0000-0000-0000-00000000000a', 'plaid-a@test.dev');
SELECT is(plaid_retire_imported_ids('item-a'), 1, 'only the Plaid-backed row is retired');
RESET ROLE;

SELECT is((SELECT imported_id FROM transactions WHERE payee = 'Target' AND account_id = (SELECT id FROM fx WHERE key = 'acct_a')),
  'plaid-prev:plaid-txn-1', 'Plaid IDs get the plaid-prev: prefix');
SELECT is((SELECT imported_id FROM transactions WHERE payee = 'Coffee'), 'csv:abc', 'YNAB imports are untouched');
SELECT is((SELECT imported_id FROM transactions WHERE payee = 'Opening'), 'crest:opening_balance',
  'the opening balance is untouched');
SELECT is((SELECT imported_id FROM transactions WHERE payee = 'Older'), 'plaid-prev:already',
  'already-retired IDs are not prefixed twice');
SELECT is((SELECT imported_id FROM transactions WHERE payee = 'Target' AND account_id = (SELECT id FROM fx WHERE key = 'acct_b')),
  'plaid-txn-b', 'other connections are untouched');

SELECT * FROM finish();
ROLLBACK;
