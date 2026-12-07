-- Test fixture loaded after db/seed.sql into monedero_test only (see
-- mise-tasks/test/e2e). A debit account with two reserved envelopes, a friend who owes a
-- share of purchases, a groceries category, and a credit card with two cycles
-- for the November story.

insert into party (id, workspace_id, kind, display_name, status) values
  ('00000000-0000-7000-8000-000000000102', '00000000-0000-7000-8000-000000000001', 'PERSON',      'Sam',             'ACTIVE'),
  ('00000000-0000-7000-8000-000000000103', '00000000-0000-7000-8000-000000000001', 'INSTITUTION', 'Banco de prueba', 'ACTIVE');

insert into financial_account
  (id, workspace_id, owner_party_id, institution_party_id, account_type, stable_name, currency, status,
   credit_limit_atoms, closing_day, payment_window_days) values
  ('00000000-0000-7000-8000-000000000201', '00000000-0000-7000-8000-000000000001',
   '00000000-0000-7000-8000-000000000101', '00000000-0000-7000-8000-000000000103',
   'CASH', 'Débito de prueba', 'MXN', 'ACTIVE', null, null, null),
  ('00000000-0000-7000-8000-000000000202', '00000000-0000-7000-8000-000000000001',
   '00000000-0000-7000-8000-000000000101', '00000000-0000-7000-8000-000000000103',
   'CREDIT_CARD', 'Tarjeta de prueba', 'MXN', 'ACTIVE', 500000000, 5, 20);

-- Parent rows first: ledger_account.parent_id references ledger_account.
insert into ledger_account
  (id, workspace_id, financial_account_id, parent_id, party_id, code, account_class, role, normal_balance, allows_direct_posting) values
  ('00000000-0000-7000-8000-000000000301', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000201', null, null,
   'asset:cash:test', 'ASSET', 'PHYSICAL_CASH', 'DEBIT', false);

insert into ledger_account
  (id, workspace_id, financial_account_id, parent_id, party_id, code, display_name, account_class, role, normal_balance) values
  ('00000000-0000-7000-8000-000000000302', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000201', '00000000-0000-7000-8000-000000000301', null,
   'asset:cash:test:available', 'Disponible', 'ASSET', 'ENVELOPE_AVAILABLE', 'DEBIT'),
  ('00000000-0000-7000-8000-000000000303', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000201', '00000000-0000-7000-8000-000000000301', null,
   'asset:cash:test:savings', 'Ahorro', 'ASSET', 'ENVELOPE_RESERVED', 'DEBIT'),
  ('00000000-0000-7000-8000-000000000304', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000201', '00000000-0000-7000-8000-000000000301', null,
   'asset:cash:test:trip', 'Viaje', 'ASSET', 'ENVELOPE_RESERVED', 'DEBIT'),
  ('00000000-0000-7000-8000-000000000305', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000202', null, null,
   'liability:card:test', null, 'LIABILITY', 'CARD_LIABILITY', 'CREDIT'),
  ('00000000-0000-7000-8000-000000000306', '00000000-0000-7000-8000-000000000001', null, null, '00000000-0000-7000-8000-000000000102',
   'asset:receivable:sam', null, 'ASSET', 'RECEIVABLE', 'DEBIT');

insert into category (id, workspace_id, parent_id, code, display_name) values
  ('00000000-0000-7000-8000-000000000402', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000401', 'GROCERIES', 'Súper');

insert into category_tag (workspace_id, category_id, tag) values
  ('00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000402', 'MONTHLY_SPENDING');

insert into card_cycle (id, workspace_id, account_id, starts_on, ends_on, closes_on, due_on) values
  ('00000000-0000-7000-8000-000000000501', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000202',
   '2026-10-06', '2026-11-05', '2026-11-05', '2026-11-25'),
  ('00000000-0000-7000-8000-000000000502', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000202',
   '2026-11-06', '2026-12-05', '2026-12-05', '2026-12-25');
