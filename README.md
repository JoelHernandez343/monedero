# Monedero

Personal finance app migrating from spreadsheet workbooks to a ledger-based API: a TypeScript API (`apps/api`, Bun locally and Node on AWS Lambda) over PostgreSQL, a terminal client (`apps/cli`), and the HTTP contract they share (`packages/contract`, zod schemas).

## Documents

The executable schema is versioned in [`db/`](db/): `schema.sql` (tables), `indexes.sql`
(Aurora DSQL syntax), `views.sql`, and `seed.sql` (a generic base catalog). It holds only what the application uses today; tables for later features arrive with them.

## Local development

Requirements: [mise](https://mise.jdx.dev) and [Podman](https://podman.io). mise installs the pinned Bun and Node versions.

```sh
mise run setup   # once: tools, dependencies, and the git pre-push hook
mise run dev     # PostgreSQL (schema created on first run) + API with watch mode on :3000
mise run down    # stop PostgreSQL and the Podman VM
```

| Task | What it does |
| --- | --- |
| `mise run dev` / `down` | Start or stop everything |
| `mise run check` | Fast checks without a database: Bun-API portability, type-check, unit tests (Bun) |
| `mise run check:all` | Everything, including generated-type freshness and end-to-end tests on Node. Runs on `git push` |
| `mise run test:e2e` | End-to-end tests on Node against the separate `monedero_test` database |
| `mise run db:up` / `db:down` | Start or stop PostgreSQL only |
| `mise run db:psql` | Interactive `psql` inside the container |
| `mise run db:query 'select ...'` | Run one SQL statement |
| `mise run db:backup` | Back up your data to `out/backups/` (not in git) |
| `mise run db:restore <file>` | Replace your data with a backup |
| `mise run db:reset` | Recreate the schema from `db/` with the base catalog and your personal seed (`data/seed.sql`, if present); refuses if transactions exist unless `--force` |
| `mise run db:types` | Regenerate Kysely types (`apps/api/src/db/types.ts`) after a schema change |
| `mise run db:destroy` | Remove the container and its data volume |
| `mise run api:node` | Run the API on Node, the Lambda runtime |

One-line tasks are defined in `mise.toml`; multi-line tasks are scripts in [`mise-tasks/`](mise-tasks/), where the path is the task name (`mise-tasks/db/reset` → `db:reset`).

### CLI

`apps/cli` is a terminal client for the API (Bun + [Ink](https://github.com/vadimdemedes/ink)). Run it with `mise run cli -- <command>`, or link the launcher once: `ln -s "$PWD/apps/cli/bin/monedero" ~/.local/bin/monedero`.

The commands come in three groups:

| Group | Commands | For |
| --- | --- | --- |
| Interactive | `monedero` | Browsing balances (on any past date), card cycles, spending, MSI and fixed charges, and transactions, page by page; and a form for every movement |
| Everyday | `balances [--as-of]`, `cards`, `cards edit <card>`, `cycles [<card>]`, `cycles edit <id>`, `spending [--month]`, `schedules`, `transactions`, `transaction show|reverse|correct|edit <id>`, and the movements: `expense add`, `income add`, `payment add`, `envelope move`, `reimbursement add`, `refund add`, `adjustment add`, `fortnight status`; and schedules: `msi add`, `fixed add`, `schedules charge`, `schedules cancel` | People in a terminal, scripts, and agents |
| Migration | `migrate import <folder>`, `migrate compare <folder>`, `migrate export [file]` | Moving the spreadsheets into the API; removed once they retire |

`monedero <command> --help` lists a command's options. Every command accepts `--json`: the result goes to stdout as JSON (amounts as strings of atoms), and progress and errors go to stderr. Unknown flags and malformed dates are rejected; usage mistakes exit with code 2, other failures with 1.

Every movement command takes `--key`: running it again with the same key never records the movement twice, so a script or agent can retry safely. A card charge or refund goes to the card cycle of its date; the API creates the cycle from the card's closing day when needed, and `cycles edit` corrects its dates from the statement. A payment applies to one statement: by default the latest closed one with something pending. `expense add --owed-by NAME [--owed AMOUNT]` records a purchase that someone else pays you back, in part or in full; `reimbursement add` records when they do.

MSI purchases and fixed charges are schedules. `msi add` spreads a purchase over its installments: the first on the purchase date, the rest on the first day of each following card cycle. `fixed add` adds a monthly charge, automatic or paid by hand. `schedules charge [--until]` charges what is due (installments and automatic fixed charges, split with whoever shares them) and lists the fixed charges waiting to be paid by hand; running it again only charges what is new, so a scheduled job can run it daily. A fixed charge paid by hand, with any account, is linked with `expense add --pays NAME` (the CLI suggests the likely one) or later with `transaction edit --pays NAME`.

When a fortnight starts, `fortnight status` (or "Start a fortnight" in the interactive mode, which then walks through the deposit, gains or adjustments, and what to set aside) warns about statements to pay before the next fortnight, installments and automatic charges not charged yet, and fixed charges still to pay by hand.

Money is never edited in place. `transaction reverse` undoes a transaction with a mirror on its own date, marked as a reversal (what it paid, like an MSI installment, is pending again); `transaction correct` reverses it and records the corrected version; lists hide reversed pairs unless `--all`. `transaction edit` changes only what describes a transaction: description, note, a line's category, or the statement a card payment applies to.

How the workbook maps onto Monedero is personal, so it lives outside git in `data/workbook.json`: file names in an import folder, the credit cards to import (names in the workbook, limits, payment window), and the ledger accounts its columns post to (what can be spent, reserved envelopes, receivables). `mise run setup` creates it from [`data/workbook.example.json`](data/workbook.example.json) for you to fill in. Set `MONEDERO_WORKBOOK` to use another file.

### Inputs, outputs, and personal data

| Folder | Holds | Environment variable |
| --- | --- | --- |
| `data/` | Your inputs: `seed.sql` (your parties, bank accounts, envelopes, and categories), `workbook.json`, and, for example, workbook copies | `MONEDERO_DATA_DIR` |
| `out/` | Generated files: `exports/` from the CLI, `backups/` from `db:backup` | `MONEDERO_OUTPUT_DIR` |

Both are ignored by git, except the `*.example.*` files in `data/` (copy them without `.example` to start); so are `*.xlsx`, `*.dump`, and `workbook.json` anywhere in the repository. Relative paths are taken from the repository root. To keep your data somewhere else, set the variables in `mise.local.toml` (ignored by git), which mise and the CLI launcher load:

```toml
[env]
MONEDERO_DATA_DIR = "{{config_root}}/../finance-data/data"
MONEDERO_OUTPUT_DIR = "{{config_root}}/../finance-data/out"
```

Importing an outdated copy with `migrate import`: pass the date the copy was taken as `--until`, otherwise its future rows (plans at the time) are imported as facts. To replace imported data with newer workbooks: `mise run db:backup`, `mise run db:reset --force`, then import.

### Where your data lives

Everything you post to the local API is stored in the `monedero` database, inside the `monedero-pgdata` Podman volume. It survives `down`, restarts, and container recreation; only `db:destroy` or `db:reset --force` delete it. Tests use a separate `monedero_test` database and never touch your data. Take a `db:backup` before schema changes.

Money travels as strings of integer atoms (1 MXN = 10,000 atoms). Example:

```sh
curl -X POST localhost:3000/transactions -H 'content-type: application/json' -d '{
  "type": "CASH_EXPENSE", "effectiveDate": "2026-11-12", "description": "Café",
  "idempotencyKey": "cafe-1",
  "entries": [
    { "ledgerAccountId": "00000000-0000-7000-8000-000000000307", "amountAtoms": "500000" },
    { "ledgerAccountId": "00000000-0000-7000-8000-000000000302", "amountAtoms": "-500000" }
  ]}'
curl localhost:3000/balances
```

## Workbook copies

Workbook snapshots are personal data: keep them outside git, one folder per copy (for example `data/xlsx/2026-12-06/`). Each folder holds the balance workbook and, later, other workbooks (`files` in `workbook.json` names them); the CLI imports and compares a whole folder. They are the regression inputs for the migration: test fixtures derived from them use fictional amounts.

## Current status

The relational data model is defined in `db/`. The API posts balanced transactions and reports balances, card-cycle debt, cash per fortnight, and schedules (MSI and fixed charges). The CLI imports `balance.xlsx` and reproduces every card cycle and fortnight of the workbook to the cent. Next: importing the remaining workbooks, then authentication and deployment.
