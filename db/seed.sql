-- Monedero: base catalog for every local database (no accounts, no transactions).
--
-- Loaded by `mise run db:reset`. Your own parties, bank accounts, and
-- categories go in a personal seed (data/seed.sql, not in git; see
-- data/seed.example.sql), loaded right after this file into your database
-- only. Credit cards and their cycles come from the workbook import
-- (`monedero import`) or the API; tests add theirs from db/fixtures/e2e.sql.
-- IDs are fixed so requests and tests can reference them; the last block of
-- each ID groups records by kind:
--   ...0001       workspace          ...01xx  parties
--   ...02xx       financial accounts ...03xx  ledger accounts
--   ...04xx       categories         ...05xx  card cycles

insert into workspace (id, name) values
  ('00000000-0000-7000-8000-000000000001', 'Personal');

insert into party (id, workspace_id, kind, display_name, status) values
  ('00000000-0000-7000-8000-000000000101', '00000000-0000-7000-8000-000000000001', 'SELF', 'Me', 'ACTIVE');

insert into workspace_member (workspace_id, user_subject, party_id, role) values
  ('00000000-0000-7000-8000-000000000001', 'local-dev-user', '00000000-0000-7000-8000-000000000101', 'OWNER');

insert into ledger_account
  (id, workspace_id, financial_account_id, parent_id, party_id, code, account_class, role, normal_balance) values
  ('00000000-0000-7000-8000-000000000307', '00000000-0000-7000-8000-000000000001', null, null, null,
   'expense:general', 'EXPENSE', 'EXPENSE', 'DEBIT'),
  ('00000000-0000-7000-8000-000000000308', '00000000-0000-7000-8000-000000000001', null, null, null,
   'income:salary', 'INCOME', 'INCOME', 'CREDIT'),
  ('00000000-0000-7000-8000-000000000309', '00000000-0000-7000-8000-000000000001', null, null, null,
   'equity:opening', 'EQUITY', 'OPENING_BALANCE', 'CREDIT'),
  ('00000000-0000-7000-8000-000000000310', '00000000-0000-7000-8000-000000000001', null, null, null,
   'income:other', 'INCOME', 'INCOME', 'CREDIT'),
  -- Counterpart for workbook corrections whose cash side is unknown (debt!M).
  ('00000000-0000-7000-8000-000000000311', '00000000-0000-7000-8000-000000000001', null, null, null,
   'equity:workbook-clearing', 'EQUITY', 'IMPORT_CLEARING', 'CREDIT');

-- Category tags drive the debt report columns: TRANSPORT, FOOD, FIXED, and
-- INSTALLMENT get their own column; everything else is monthly spending.
insert into category (id, workspace_id, parent_id, code, display_name) values
  ('00000000-0000-7000-8000-000000000401', '00000000-0000-7000-8000-000000000001', null, 'FOOD',       'Food'),
  ('00000000-0000-7000-8000-000000000403', '00000000-0000-7000-8000-000000000001', null, 'HOUSEHOLD',  'Household'),
  ('00000000-0000-7000-8000-000000000404', '00000000-0000-7000-8000-000000000001', null, 'STREAMING',  'Streaming'),
  ('00000000-0000-7000-8000-000000000405', '00000000-0000-7000-8000-000000000001', null, 'GAS',        'Gas'),
  ('00000000-0000-7000-8000-000000000406', '00000000-0000-7000-8000-000000000001', null, 'COFFEE',     'Coffee'),
  ('00000000-0000-7000-8000-000000000407', '00000000-0000-7000-8000-000000000001', null, 'GENERAL',    'General'),
  ('00000000-0000-7000-8000-000000000408', '00000000-0000-7000-8000-000000000001', null, 'TRANSPORT',  'Transport'),
  ('00000000-0000-7000-8000-000000000409', '00000000-0000-7000-8000-000000000001', null, 'FIXED',      'Fixed charges'),
  ('00000000-0000-7000-8000-000000000410', '00000000-0000-7000-8000-000000000001', null, 'MSI',        'Interest-free installments'),
  ('00000000-0000-7000-8000-000000000411', '00000000-0000-7000-8000-000000000001', null, 'ADJUSTMENT', 'Adjustments');

insert into category_tag (workspace_id, category_id, tag) values
  ('00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000401', 'FOOD'),
  ('00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000403', 'MONTHLY_SPENDING'),
  ('00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000404', 'FIXED'),
  ('00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000405', 'TRANSPORT'),
  ('00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000406', 'MONTHLY_SPENDING'),
  ('00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000407', 'MONTHLY_SPENDING'),
  ('00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000408', 'TRANSPORT'),
  ('00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000409', 'FIXED'),
  ('00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000410', 'INSTALLMENT'),
  -- Imported adjustments are unclassified lumps: the budget leaves them out.
  ('00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000411', 'NOT_BUDGETED');
