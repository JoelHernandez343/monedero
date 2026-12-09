-- Monedero: secondary indexes.
--
-- Written for Aurora DSQL, where index creation is always asynchronous and
-- requires the ASYNC keyword. For local PostgreSQL, remove the keyword first:
--
--   sed 's/INDEX ASYNC/INDEX/' db/indexes.sql
--
-- Run after schema.sql, in autocommit mode (one DDL statement per transaction).
-- Uniqueness and primary keys are declared in schema.sql; these indexes only
-- speed up reads. DSQL indexes support at most 8 key columns and 24 per table.

-- Transaction timeline by date.
CREATE INDEX ASYNC financial_transaction_effective_idx
  ON financial_transaction (workspace_id, effective_date);
CREATE INDEX ASYNC financial_transaction_occurred_idx
  ON financial_transaction (workspace_id, occurred_at);

-- Account balance and ledger as of a date (use cases 1 and 2).
CREATE INDEX ASYNC ledger_entry_account_date_idx
  ON ledger_entry (workspace_id, ledger_account_id, effective_date);

-- Spending by category for a month, year, or longer range (use cases 3 and 7).
CREATE INDEX ASYNC ledger_entry_category_date_idx
  ON ledger_entry (workspace_id, category_id, effective_date)
  WHERE category_id IS NOT NULL;

-- Entries of a card cycle: purchases and payments (card debt, use case 1).
-- Finding the cycle for a date uses the unique (account_id, closes_on) key.
CREATE INDEX ASYNC ledger_entry_card_cycle_idx
  ON ledger_entry (workspace_id, card_cycle_id)
  WHERE card_cycle_id IS NOT NULL;

-- Due work: fixed charges, MSI, and expected income (use case 4).
CREATE INDEX ASYNC schedule_occurrence_due_idx
  ON schedule_occurrence (workspace_id, due_on)
  WHERE state = 'SCHEDULED';
