# AGENTS.md

This file provides guidance to coding agents (Claude Code, Gemini, and others) when working with code in this repository.

## What this is

Monedero is a personal finance app migrating from spreadsheet workbooks to a double-entry ledger: a TypeScript API (`apps/api`) over PostgreSQL, plus a terminal client (`apps/cli`). Locally it runs on Bun with PostgreSQL 16 in Podman; in production it targets AWS Lambda on Node with Aurora DSQL.

## Commands

Everything goes through mise (`mise tasks` lists them; one-line tasks live in `mise.toml`, multi-line ones are scripts in `mise-tasks/`, where `mise-tasks/db/reset` is `db:reset`).

```sh
mise run setup        # once: tools, bun install, git hooks (core.hooksPath .githooks), data/ from its examples
mise run dev          # PostgreSQL + API with watch mode on :3000 (creates the schema on first run only)
mise run down         # stop PostgreSQL and the Podman VM
mise run check        # fast, no database: portability, typecheck, unit tests
mise run check:all    # check + e2e on Node + generated-type freshness (the pre-push hook)
mise run test:e2e     # resets monedero_test from db/ and runs the e2e suite on Node
mise run db:types     # regenerate apps/api/src/db/types.ts (Kysely) after any schema change
mise run db:query 'select * from v_account_balance'
mise run cli -- <command>   # the CLI; `mise run cli -- --help`, `<command> --help`
```

Single tests:
- Unit (Bun): `bun test --cwd apps/api -t '<name pattern>'`, or pass a file path.
- E2E (Node): the suite replays one story in order, so later tests depend on earlier ones; run it whole with `mise run test:e2e`, which resets `monedero_test` first.

## Rules that are easy to break

- **API code must run unchanged on Node.** `apps/api/src` may not use the `Bun` global or import from `"bun"` (`check:portable` greps for it; the app tsconfig only loads Node types). Bun is only the local runner and the unit-test runner.
- **TypeScript is run by type stripping** (`tsconfig.base.json`): only erasable syntax (no enums, namespaces, parameter properties), relative imports keep their `.ts` extension, and `exactOptionalPropertyTypes` plus `noUncheckedIndexedAccess` are on.
- **Money is integer atoms: 1 MXN = 10,000.** `bigint` in code and SQL (`bigint`, mapped by kysely-codegen), strings of atoms in JSON (`atoms` in `apps/api/src/http.ts`). Never use floats for amounts; convert to pesos only for display or spreadsheet cells.
- **Schema changes:** edit `db/` (the source of truth), run `mise run db:reset` (refuses to wipe a database that has transactions unless `--force`, and then backs `monedero` up first; `db:restore` is all or nothing, and `db:destroy` needs `--force`), then `mise run db:types`. `check:all` fails if the generated types drift from `db/`.
- **Aurora DSQL compatibility** (header of `db/schema.sql`): one DDL statement per transaction, foreign keys declared inline in dependency order, no sequences, triggers, arrays, or exclusion constraints, secondary indexes in `db/indexes.sql` as `CREATE INDEX ASYNC` (rewritten to plain `CREATE INDEX` for local PostgreSQL by `db:reset`).
- **Personal data never enters the repository.** Real amounts, card limits, bank aliases, and people's names stay in `data/` and `out/` (ignored except `*.example.*`; relocatable with `MONEDERO_DATA_DIR` / `MONEDERO_OUTPUT_DIR`, usually via an untracked `mise.local.toml`). Tests, fixtures, and examples use fictional values only.
- **Commit messages are a single line**: an imperative English subject, no body, no trailers.

## Code style

- Code and comments in English.
- Prefer simple, readable code over clever or overly dense expressions: favor clear names,
  flat control flow with early returns, and small focused functions over long one-liners,
  nested ternaries, or premature abstractions. Readability wins when functional style
  would make the code harder to follow.
- Avoid `as <Type>` type assertions (`as const` is fine) and non-null assertions (`!`).
  Prefer narrowing and type guards, `satisfies`, explicit annotations/generics, or Zod
  validation at external boundaries. If an assertion is unavoidable (e.g.
  `Object.fromEntries` or incomplete third-party types), isolate it in a small helper and
  document why it is safe.
- Functional style where possible: pure functions, expressions, and transformations over
  loops with mutable state, unless it costs meaningful performance.
- Prefer `const`. Use `let` only when it is reasonably necessary and the functional
  alternative would be harder to understand.
- Build arrays declaratively (`map`, `filter`, `flatMap`, `find`, `findLast`, `some`, `every`,
  `at`, `toSorted`, `toReversed`, `Object.groupBy`, `Map.groupBy`, and conditional spreads
  `[...(cond ? [x] : [])]`) instead of `const out = []; for (...) out.push(...)` or mutable
  counters. Keep `for` loops only when state genuinely carries across iterations (parsers/scanners,
  hot numeric/buffer loops) or when a `reduce` would be harder to read.
- Before finishing or committing, do a quick style pass over your diff to replace avoidable
  `for` + `.push()` loops and mutable accumulators with simpler declarative expressions.

## Architecture

### Database (`db/`)

- Double-entry ledger: a `financial_transaction` header with `ledger_entry` lines (debit positive, credit negative) that must sum to zero. Each `financial_account` (a card, a debit account) owns `ledger_account` rows; a debit account is split into envelope accounts by `role`: `ENVELOPE_AVAILABLE` (what can be spent) and any number of `ENVELOPE_RESERVED` (money set aside, named by `display_name`), and parent accounts reject direct postings.
- Multi-tenant by construction: every table carries `workspace_id` and references use composite `(workspace_id, id)` foreign keys. Until authentication exists, the API serves the fixed `MONEDERO_WORKSPACE_ID`.
- Card liability lines link to a `card_cycle`; MSI and fixed charges are `schedule` rows (with `installment_plan` / `recurring_rule`) whose `schedule_occurrence` rows are fulfilled by transactions.
- Categories drive reports through `category_tag` (`FOOD`, `TRANSPORT`, `FIXED`, `INSTALLMENT`, `MONTHLY_SPENDING`, …), not through hardcoded category IDs.
- Seeds: `db/seed.sql` is a generic catalog with fixed IDs whose last block groups kinds (`01xx` parties, `02xx` financial accounts, `03xx` ledger accounts, `04xx` categories, `05xx` card cycles). `db:reset` then loads the personal `data/seed.sql` if present (an empty `MONEDERO_DATA_SEED` skips it); the e2e suite loads `db/fixtures/e2e.sql` instead and never the personal seed.

### Contract (`packages/contract`)

The API's HTTP contract as zod schemas, shared by both apps: `requests` (bodies and query strings, which the API validates with `zValidator`) and `responses` (one schema per response shape; routes check what they return with `satisfies Body<typeof responses.x>`, the CLI parses every response with them, and the e2e suite checks every read endpoint against them). Change an endpoint here first. Amounts are strings of atoms on the wire: requests transform them to `bigint`, responses keep them as strings (`atomsText`).

### API (`apps/api`)

- Hono app built by `createApp(db, workspaceId)` (`src/app.ts`); `src/runtime.ts` wires config and Kysely, and both entry points share it: `src/dev.ts` (Bun) and `src/node.ts` (Node, the Lambda shape).
- Routes are grouped by area in `src/routes/` and validate input with the contract's request schemas. All posting goes through `src/ledger/post-transaction.ts`, which enforces balance, postable accounts, and occurrence fulfillment, and raises `LedgerError` codes that `app.ts` maps to HTTP 409/422.
- Card cycles (`src/ledger/card-cycles.ts`): a charge to a card without `cardCycleId` goes to the cycle containing its date, created from the card's `closing_day` and `payment_window_days` if needed, between the known cycles. Closing dates are not shifted for weekends (the real history shows banks keep the day); `PATCH /card-cycles/:id` corrects dates from a statement and rejects overlaps. Payments always name their cycle.
- Corrections (`src/ledger/corrections.ts`): money is never edited. `POST /transactions/:id/reverse` mirrors a transaction on its own date (`reversal_of_id`) and reopens what it fulfilled; `/correct` reverses and posts the corrected version (retry-safe, not atomic); `PATCH /transactions/:id` edits only classification (description, note, merchant, a line's category, a payment's cycle) and stamps `edited_at`. `GET /transactions` hides reversed pairs unless `includeReversed=true`.
- Schedules (`src/ledger/schedules.ts`): an installment plan sent without occurrences gets them from the card's cycles (first on the purchase date, then the first day of each next cycle); recurring rules get one occurrence per period from `POST /schedules/sync`. `POST /schedules/charge-due` syncs and charges the MSI installments due, keyed `schedule:<id>#<n>` (plus `/<attempt>` after a reversal reopened the occurrence) so it is idempotent and safe for a daily scheduled job. Auto-pay fixed charges are never charged on their own: `POST /occurrences/:id/confirm` records one as the bank really charged it (date, account, amount; split with the sharing party), since banks decline or move them; manual fixed charges are linked to the expense that paid them through `fulfillsOccurrenceId` (on posting or with `PATCH /transactions/:id`). Imported fixed charges start the day after the import cutoff, since the workbook already holds the earlier ones. `POST /schedules/:id/cancel-purchase` records a bank's cancellation of an MSI purchase without reversing what was charged: `KEEP_INSTALLMENTS` posts a refund and the plan goes on, `SETTLE` also charges the installments left at once (`installment_plan.cancellation_transaction_id`) and ends the plan, `UNTRACK` only cancels what is left; keyed `schedule:<id>:refund` and `schedule:<id>:settle`.
- `GET /reports/pending?asOf=` lists what needs attention on a date: closed statements with a balance due within `days` (default 15), due installments not charged, auto-pay fixed charges to confirm, and manual fixed charges still open. Read-only; recurring occurrences appear once `/schedules/sync` or `charge-due` created them.
- Every create endpoint is idempotent: transactions and schedules take an `idempotencyKey` (a repeat returns `200` with `created: false`); accounts and card cycles are matched by their natural keys (a card by one of its aliases first, then by name, so renaming a card never duplicates it on the next import). IDs are UUIDv7 generated in the application (`src/ids.ts`).
- `GET /reports/projection?asOf=&until=` (`src/ledger/projection.ts`) computes what is coming, never stored: pending MSI installments and fixed charges (plus what recurring rules will add) on the card cycles they will land on (cycles that do not exist yet are estimated in memory with `newCycleDates`, the rule `cycleFor` uses), and fortnights: the current one starts with the last salary deposit (`income:salary`), and each expected income (an `INFLOW` recurring rule) starts another, unless a salary arrived within 5 days of it. A statement is paid in the fortnight holding the day before it is due. By default it runs until the statement of the last MSI installment is due.
- Budget (`src/ledger/budget.ts`, table `budget`, `POST /budgets`, `GET /reports/budget`): a month holds the statements that close in it and the cash spent in it. Discretionary spending is the debt sheet's monthly spending, transport, and food columns (`src/ledger/cycle-totals.ts`, shared with `/reports/debt`), on cards and in cash; the month's total (everything, MSI and fixed included) is compared with the alert. The projection adds what is left of each month's discretionary budget (discarded once the month is over), paid with the month's last statement, and a projected total per month.
- Simulations (`src/ledger/scenarios.ts`, `/scenarios`): a schedule with `scenario_id` is hypothetical. It is never synced, charged, confirmed, paid (`fulfillsOccurrenceId`), refunded, or listed with the real ones (`/schedules`, `/occurrences`, `/reports/pending`); the projection adds the plans of active scenarios by default, each item marked with its scenario (`scenarios=none` or a list of ids changes it), and they count in a month's total but not in its discretionary budget. Accepting a scenario makes its plans real and archives it.
- People (`src/ledger/people.ts`, `src/ledger/fortnights.ts`): a party's RECEIVABLE account is the balance with them (positive: they owe you; negative: you owe them). Their share of an expense, a fixed charge, or an MSI plan (`installment_plan` shares like `recurring_rule`) raises it; a recurring rule with `payee_party_id` is an obligation to them that `charge-due` records as `OBLIGATION_RECOGNITION` (expense with the FIXED category against their account, no cash); `SETTLEMENT` (you pay them) and `REIMBURSEMENT` (they pay you) move it toward zero. `GET /parties/:id/statement` shows a period; `GET /fortnights` lists fortnights from each salary received or expected. The projection carries each person's balance fortnight by fortnight and pays what you owe them in it (`settlements_atoms`).
- Reports (`src/routes/reports.ts`) rebuild the workbook's views from the ledger: `/reports/debt` (columns per card cycle from category tags, receivables as `external`) and `/reports/cash` (available and every reserved envelope per date).

### CLI (`apps/cli`)

A Bun + Ink client of the API; it never touches the database. `src/api.ts` is a typed client with one function per endpoint, built on the contract. `src/main.ts` routes to one module per command in `src/commands/` (everyday commands, and the temporary `migrate` group); each builds a report and renders it as text or, with `--json`, prints it through `src/output.ts`. Arguments go through `src/cli.ts` (strict flags, date and number validators). Every movement (expense, income, card payment, envelope move, reimbursement, refund) is built in `src/movements.ts`, shared by the commands and the interactive forms (`src/ui/forms.tsx` on the generic `src/ui/form.tsx`); only where the values come from differs. Interactive views (`src/ui/views.tsx`) use ↑↓ for pages and ←→ for what the view is about (card, section, month, or date). The interface (help, messages, tables, and the descriptions the importer stores) is in English. `migrate import` turns a workbook folder (`balance.xlsx`) into an idempotent plan: every additive term of a cell formula becomes its own transaction keyed by its source cell (`src/workbook/formula.ts`, `src/import/plan.ts`), then `src/import/execute.ts` posts it. `migrate compare` checks the API's reports against the workbook cell by cell. When `<data>/workbook.json` has a `parents` section, `migrate import` also reads the parents-balance workbook (`src/workbook/parents-workbook.ts`, `src/import/parents-plan.ts`): one sheet per fortnight; purchases `debt!H` already put on the person's account are recognized (any sheet, future ones included), the rest of each side is recorded as `OBLIGATION_RECOGNITION`, the `balance!E` term that paid a sheet's net (adjusted by the next sheet's carry rows, which are not recorded) becomes a `SETTLEMENT`, `parents.evenOn` adds a correction that zeroes the history (counting each recognized purchase on its sheet's date), and `parents.obligations` become recurring obligations from the cutoff. `migrate compare` then shows unmatched payments, purchases on no sheet, and the balance now against what the next sheets list. Everything personal about the workbook (file names, cards, the ledger accounts its columns post to) comes from `<data>/workbook.json` (`src/import/config.ts`), so the code holds no real names; folder locations come from `src/paths.ts`. The bin launcher (`apps/cli/bin/monedero`) loads the project's mise environment without changing the working directory, so relative paths resolve from where it is called.
