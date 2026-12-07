-- Monedero: views.
--
-- Regular views only (DSQL has no materialized views). Run after schema.sql,
-- one statement per transaction. More views are added as their use cases are
-- implemented.
--
-- sum(bigint) returns numeric in PostgreSQL, so money sums are cast back to
-- bigint (atoms are integers by definition).

-- Integrity check replacing a deferred trigger: posted transactions whose
-- entries do not sum to zero per currency. Must always return no rows.
create view v_unbalanced_transaction as
select workspace_id,
       transaction_id,
       currency,
       sum(amount_atoms)::bigint as imbalance_atoms
from ledger_entry
where status = 'POSTED'
group by workspace_id, transaction_id, currency
having sum(amount_atoms) <> 0;

-- Posted actual balance per ledger account (debit-positive).
create view v_account_balance as
select workspace_id,
       ledger_account_id,
       currency,
       sum(amount_atoms)::bigint as balance_atoms
from ledger_entry
where status = 'POSTED'
  and reality = 'ACTUAL'
group by workspace_id, ledger_account_id, currency;

-- Posted actual spending by category and calendar month (use cases 3 and 7).
create view v_monthly_category_spending as
select e.workspace_id,
       date_trunc('month', e.effective_date)::date as month,
       e.category_id,
       e.currency,
       sum(e.amount_atoms)::bigint as spent_atoms
from ledger_entry e
join ledger_account a
  on a.workspace_id = e.workspace_id
 and a.id = e.ledger_account_id
where e.status = 'POSTED'
  and e.reality = 'ACTUAL'
  and a.account_class = 'EXPENSE'
group by e.workspace_id, date_trunc('month', e.effective_date)::date,
         e.category_id, e.currency;
