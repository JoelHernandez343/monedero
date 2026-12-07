-- Example personal seed. Copy it to data/seed.sql (not in git) and make it
-- yours: `mise run db:reset` loads it right after db/seed.sql, into your
-- database only. IDs continue db/seed.sql's numbering (see its header).
--
-- Note: the workbook importer (`monedero import`) still expects the codes of
-- its source workbook for cash and receivables; adjust them here to match.

update workspace set name = 'Mis finanzas' where id = '00000000-0000-7000-8000-000000000001';
update party set display_name = 'Alex' where id = '00000000-0000-7000-8000-000000000101';

insert into party (id, workspace_id, kind, display_name, status) values
  ('00000000-0000-7000-8000-000000000102', '00000000-0000-7000-8000-000000000001', 'PERSON',      'Sam',           'ACTIVE'),
  ('00000000-0000-7000-8000-000000000103', '00000000-0000-7000-8000-000000000001', 'INSTITUTION', 'Banco Ejemplo', 'ACTIVE');

-- A debit account with what can be spent and two reserved envelopes.
insert into financial_account
  (id, workspace_id, owner_party_id, institution_party_id, account_type, stable_name, currency, status) values
  ('00000000-0000-7000-8000-000000000201', '00000000-0000-7000-8000-000000000001',
   '00000000-0000-7000-8000-000000000101', '00000000-0000-7000-8000-000000000103',
   'CASH', 'Débito', 'MXN', 'ACTIVE');

-- Parent rows first: ledger_account.parent_id references ledger_account.
insert into ledger_account
  (id, workspace_id, financial_account_id, parent_id, party_id, code, account_class, role, normal_balance, allows_direct_posting) values
  ('00000000-0000-7000-8000-000000000301', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000201', null, null,
   'asset:cash:debit', 'ASSET', 'PHYSICAL_CASH', 'DEBIT', false);

insert into ledger_account
  (id, workspace_id, financial_account_id, parent_id, party_id, code, display_name, account_class, role, normal_balance) values
  ('00000000-0000-7000-8000-000000000302', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000201', '00000000-0000-7000-8000-000000000301', null,
   'asset:cash:debit:available', 'Disponible', 'ASSET', 'ENVELOPE_AVAILABLE', 'DEBIT'),
  ('00000000-0000-7000-8000-000000000303', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000201', '00000000-0000-7000-8000-000000000301', null,
   'asset:cash:debit:savings', 'Ahorro', 'ASSET', 'ENVELOPE_RESERVED', 'DEBIT'),
  ('00000000-0000-7000-8000-000000000304', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000201', '00000000-0000-7000-8000-000000000301', null,
   'asset:cash:debit:reserve', 'Fondo de emergencia', 'ASSET', 'ENVELOPE_RESERVED', 'DEBIT'),
  -- What Sam owes you for purchases you paid for them.
  ('00000000-0000-7000-8000-000000000306', '00000000-0000-7000-8000-000000000001', null, null, '00000000-0000-7000-8000-000000000102',
   'asset:receivable:sam', null, 'ASSET', 'RECEIVABLE', 'DEBIT');

-- A subcategory of Comida (FOOD) that counts as monthly spending.
insert into category (id, workspace_id, parent_id, code, display_name) values
  ('00000000-0000-7000-8000-000000000402', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000401', 'GROCERIES', 'Súper');

insert into category_tag (workspace_id, category_id, tag) values
  ('00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000402', 'MONTHLY_SPENDING');
