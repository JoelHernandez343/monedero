// End-to-end tests on Node (the Lambda runtime), against a freshly reset
// database: `mise run test:e2e`. Replays the November story from db/fixtures/e2e.sql.
import { serve, type ServerType } from '@hono/node-server';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { responses } from '@monedero/contract';
import { appFromEnv } from '../../src/runtime.ts';

const ACCOUNT = {
  available: '00000000-0000-7000-8000-000000000302',
  savings: '00000000-0000-7000-8000-000000000303',
  card: '00000000-0000-7000-8000-000000000305',
  samReceivable: '00000000-0000-7000-8000-000000000306',
  expense: '00000000-0000-7000-8000-000000000307',
  salary: '00000000-0000-7000-8000-000000000308',
  opening: '00000000-0000-7000-8000-000000000309',
};
const CATEGORY = { groceries: '00000000-0000-7000-8000-000000000402', household: '00000000-0000-7000-8000-000000000403' };
const CYCLE = { nov: '00000000-0000-7000-8000-000000000501', dec: '00000000-0000-7000-8000-000000000502' };
const DEBIT_ACCOUNT = '00000000-0000-7000-8000-000000000201';
const CARD_ACCOUNT = '00000000-0000-7000-8000-000000000202';

const mxn = (pesos: number) => String(pesos * 10_000);

let server: ServerType;
let baseUrl: string;
let closeDb: () => Promise<void>;

// Responses are loosely typed on purpose: the assertions check their shape.
async function request(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : null,
  });
  return { status: response.status, body: await response.json() };
}

const post = (body: unknown) => request('POST', '/transactions', body);

before(async () => {
  const { app, db } = appFromEnv();
  closeDb = () => db.destroy();
  server = serve({ fetch: app.fetch, port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await closeDb();
});

describe('November story', () => {
  test('posts the opening balance, purchase, split payment, salary, savings, and reimbursement', async () => {
    const transactions = [
      { type: 'OPENING_BALANCE', effectiveDate: '2026-11-01', description: 'Saldo inicial', idempotencyKey: 'e2e:opening',
        entries: [{ ledgerAccountId: ACCOUNT.available, amountAtoms: mxn(20_000) }, { ledgerAccountId: ACCOUNT.opening, amountAtoms: mxn(-20_000) }] },
      { type: 'PURCHASE', effectiveDate: '2026-11-10', description: 'Súper con Sam', idempotencyKey: 'e2e:groceries',
        entries: [
          { ledgerAccountId: ACCOUNT.expense, amountAtoms: mxn(450), categoryId: CATEGORY.groceries },
          { ledgerAccountId: ACCOUNT.expense, amountAtoms: mxn(150), categoryId: CATEGORY.household },
          { ledgerAccountId: ACCOUNT.samReceivable, amountAtoms: mxn(400) },
          { ledgerAccountId: ACCOUNT.card, amountAtoms: mxn(-1_000), cardCycleId: CYCLE.dec, externalRef: 'REF-7731' },
        ] },
      { type: 'CARD_PAYMENT', effectiveDate: '2026-11-14', description: 'Pago de tarjeta', idempotencyKey: 'e2e:payment',
        entries: [
          { ledgerAccountId: ACCOUNT.card, amountAtoms: mxn(2_500), cardCycleId: CYCLE.nov },
          { ledgerAccountId: ACCOUNT.card, amountAtoms: mxn(500), cardCycleId: CYCLE.dec },
          { ledgerAccountId: ACCOUNT.available, amountAtoms: mxn(-3_000) },
        ] },
      { type: 'INCOME', effectiveDate: '2026-11-15', description: 'Quincena', idempotencyKey: 'e2e:salary',
        entries: [{ ledgerAccountId: ACCOUNT.available, amountAtoms: mxn(15_000) }, { ledgerAccountId: ACCOUNT.salary, amountAtoms: mxn(-15_000) }] },
      { type: 'ENVELOPE_TRANSFER', effectiveDate: '2026-11-15', description: 'Apartar ahorro', idempotencyKey: 'e2e:savings',
        entries: [{ ledgerAccountId: ACCOUNT.savings, amountAtoms: mxn(2_000) }, { ledgerAccountId: ACCOUNT.available, amountAtoms: mxn(-2_000) }] },
      { type: 'REIMBURSEMENT', effectiveDate: '2026-11-16', description: 'Sam paga su parte', idempotencyKey: 'e2e:sam-pays',
        entries: [{ ledgerAccountId: ACCOUNT.available, amountAtoms: mxn(400) }, { ledgerAccountId: ACCOUNT.samReceivable, amountAtoms: mxn(-400) }] },
    ];
    for (const transaction of transactions) {
      const { status, body } = await post(transaction);
      assert.equal(status, 201, JSON.stringify(body));
    }
  });

  test('computes the envelope balances', async () => {
    const { body } = await request('GET', '/balances');
    const balance = (code: string) => body.find((row: { code: string }) => row.code === code)?.balance_atoms;
    assert.equal(balance('asset:cash:test:available'), mxn(30_400)); // 20,000 - 3,000 + 15,000 - 2,000 + 400
    assert.equal(balance('asset:cash:test:savings'), mxn(2_000));
    assert.equal(balance('asset:receivable:sam'), '0');
  });

  test('computes what is pending on each card cycle', async () => {
    const { body } = await request('GET', `/cards/${CARD_ACCOUNT}/cycles`);
    assert.deepEqual(
      body.map((cycle: { closes_on: string; pending_atoms: string }) => [cycle.closes_on, cycle.pending_atoms]),
      [['2026-11-05', mxn(-2_500)], ['2026-12-05', mxn(500)]],
    );
  });

  test('reports the debt sheet columns per card cycle', async () => {
    const { body } = await request('GET', '/reports/debt?from=2026-11-01&to=2026-12-31');
    const row = (closesOn: string) => body.find((cycle: { closes_on: string }) => cycle.closes_on === closesOn);
    // Dec cycle: groceries + household are monthly spending, Sam's share is external.
    assert.equal(row('2026-12-05').monthly_spending, mxn(600));
    assert.equal(row('2026-12-05').external, mxn(400));
    assert.equal(row('2026-12-05').subtotal_debt, mxn(1_000));
    assert.equal(row('2026-12-05').payments, mxn(500));
    assert.equal(row('2026-12-05').pending, mxn(500));
    assert.equal(row('2026-11-05').pending, mxn(-2_500));
  });

  test('computes balances as of a date', async () => {
    const { body } = await request('GET', '/balances?asOf=2026-11-10');
    const available = body.find((row: { code: string }) => row.code === 'asset:cash:test:available');
    assert.equal(available.balance_atoms, mxn(20_000)); // only the opening balance by then
  });

  test('reports cash per date with every reserved envelope', async () => {
    const { body } = await request('GET', '/reports/cash');
    const salaryDay = body.find((row: { date: string }) => row.date === '2026-11-15');
    assert.deepEqual(salaryDay, {
      date: '2026-11-15', income: mxn(15_000), adjustments: '0', card_payments: '0',
      available: mxn(30_000), // 20,000 - 3,000 + 15,000 - 2,000 set aside
      envelopes: [
        { code: 'asset:cash:test:savings', name: 'Savings', balance: mxn(2_000) },
        { code: 'asset:cash:test:trip', name: 'Trip', balance: '0' },
      ],
      total: mxn(32_000),
    });
  });

  test('reports November spending by category', async () => {
    const { body } = await request('GET', '/spending?month=2026-11');
    assert.deepEqual(
      body.map((row: { code: string; spent_atoms: string }) => [row.code, row.spent_atoms]),
      [['GROCERIES', mxn(450)], ['HOUSEHOLD', mxn(150)]],
    );
  });
});

describe('accounts, cycles, and schedules', () => {
  test('creates a credit card once', async () => {
    const card = { name: 'Tarjeta E2E', type: 'CREDIT_CARD', creditLimitAtoms: mxn(30_000), closingDay: 3, paymentWindowDays: 20 };
    const first = await request('POST', '/accounts', card);
    const again = await request('POST', '/accounts', card);
    assert.equal(first.status, 201);
    assert.equal(again.status, 200);
    assert.equal(again.body.ledgerAccountId, first.body.ledgerAccountId);
  });

  test('edits a card and still finds it by its workbook alias after a rename', async () => {
    const created = await request('POST', '/accounts', {
      name: 'Workbook card', type: 'CREDIT_CARD', closingDay: 10, paymentWindowDays: 20,
      aliases: [{ alias: 'WB', sourceSystem: 'WORKBOOK' }],
    });
    const id = created.body.financialAccountId;
    const edited = await request('PATCH', `/accounts/${id}`, {
      name: 'Renamed card', creditLimitAtoms: mxn(40_000), closingDay: 12, status: 'CLOSED',
      addAliases: [{ alias: 'WB 2', sourceSystem: 'WORKBOOK' }],
    });
    assert.equal(edited.status, 200);
    assert.deepEqual(
      [edited.body.stable_name, edited.body.credit_limit_atoms, edited.body.closing_day, edited.body.status, edited.body.aliases.length],
      ['Renamed card', mxn(40_000), 12, 'CLOSED', 2],
    );
    // Closed today where the workspace is (America/Mexico_City), not in UTC.
    assert.equal(edited.body.closed_on, new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(new Date()));

    // The importer still sends the old name with its aliases: same card, no duplicate.
    const again = await request('POST', '/accounts', {
      name: 'Workbook card', type: 'CREDIT_CARD', aliases: [{ alias: 'WB', sourceSystem: 'WORKBOOK' }],
    });
    assert.equal(again.status, 200);
    assert.equal(again.body.financialAccountId, id);

    assert.equal((await request('PATCH', `/accounts/${id}`, {})).status, 400);
  });

  test('creates a card cycle once per closing date', async () => {
    const cycle = { accountId: CARD_ACCOUNT, startsOn: '2026-12-06', closesOn: '2027-01-05', dueOn: '2027-01-25' };
    const first = await request('POST', '/card-cycles', cycle);
    const again = await request('POST', '/card-cycles', cycle);
    assert.equal(first.status, 201);
    assert.equal(again.body.cycleId, first.body.cycleId);
  });

  test('puts a card charge without a cycle in the cycle of its date', async () => {
    // The card closes on the 5th with 20 days to pay; the last known cycle closes 2027-01-05.
    const charge = (key: string, date: string) => post({
      type: 'PURCHASE', effectiveDate: date, description: 'Súper', idempotencyKey: key,
      entries: [
        { ledgerAccountId: ACCOUNT.expense, amountAtoms: mxn(100), categoryId: CATEGORY.groceries },
        { ledgerAccountId: ACCOUNT.card, amountAtoms: mxn(-100) },
      ],
    });
    assert.equal((await charge('e2e:auto-cycle-1', '2027-01-20')).status, 201);
    assert.equal((await charge('e2e:auto-cycle-2', '2027-02-05')).status, 201);

    const cycles = (await request('GET', `/cards/${CARD_ACCOUNT}/cycles`)).body;
    const created = cycles.find((c: { closes_on: string }) => c.closes_on === '2027-02-05');
    assert.deepEqual(
      [created.starts_on, created.closes_on, created.due_on, created.pending_atoms],
      ['2027-01-06', '2027-02-05', '2027-02-25', mxn(200)], // both charges, one cycle
    );
  });

  test('puts a card refund in the cycle of its date', async () => {
    const { status } = await post({
      type: 'REFUND', effectiveDate: '2027-01-25', description: 'Devolución', idempotencyKey: 'e2e:refund',
      entries: [
        { ledgerAccountId: ACCOUNT.card, amountAtoms: mxn(30) },
        { ledgerAccountId: ACCOUNT.expense, amountAtoms: mxn(-30), categoryId: CATEGORY.groceries },
      ],
    });
    assert.equal(status, 201);
    const cycles = (await request('GET', `/cards/${CARD_ACCOUNT}/cycles`)).body;
    const cycle = cycles.find((c: { closes_on: string }) => c.closes_on === '2027-02-05');
    assert.equal(cycle.pending_atoms, mxn(170)); // 100 + 100 charged, 30 refunded
  });

  test('creates a one-month cycle after a gap', async () => {
    const { status } = await post({
      type: 'PURCHASE', effectiveDate: '2027-06-10', description: 'Súper', idempotencyKey: 'e2e:after-gap',
      entries: [
        { ledgerAccountId: ACCOUNT.expense, amountAtoms: mxn(10), categoryId: CATEGORY.groceries },
        { ledgerAccountId: ACCOUNT.card, amountAtoms: mxn(-10) },
      ],
    });
    assert.equal(status, 201);
    const cycles = (await request('GET', `/cards/${CARD_ACCOUNT}/cycles`)).body;
    const created = cycles.find((c: { closes_on: string }) => c.closes_on === '2027-07-05');
    assert.equal(created.starts_on, '2027-06-06'); // not the day after the last known cycle (February)
  });

  test('edits the dates of a cycle and rejects overlaps', async () => {
    const cycles = (await request('GET', `/cards/${CARD_ACCOUNT}/cycles`)).body;
    const { id } = cycles.find((c: { closes_on: string }) => c.closes_on === '2027-02-05');

    const moved = await request('PATCH', `/card-cycles/${id}`, { closesOn: '2027-02-04', dueOn: '2027-02-24' });
    assert.equal(moved.status, 200);
    assert.deepEqual(moved.body, {
      id, starts_on: '2027-01-06', closes_on: '2027-02-04', due_on: '2027-02-24',
      entries_outside: 1, // the charge of 2027-02-05 stays in the cycle
    });

    const overlap = await request('PATCH', `/card-cycles/${id}`, { startsOn: '2027-01-01' });
    assert.equal(overlap.status, 422);
    assert.equal(overlap.body.error, 'INVALID_CYCLE');
  });

  test('rejects an MSI plan whose installments do not add up', async () => {
    const { status, body } = await request('POST', '/schedules', {
      type: 'INSTALLMENT', idempotencyKey: 'e2e:msi-bad', accountId: CARD_ACCOUNT, concept: 'TV', status: 'ACTIVE',
      startsOn: '2026-12-01', installment: { totalAtoms: mxn(3_000), installmentCount: 2 },
      occurrences: [{ sequenceNo: 1, dueOn: '2026-12-05', expectedAtoms: mxn(1_000) }, { sequenceNo: 2, dueOn: '2027-01-05', expectedAtoms: mxn(1_000) }],
    });
    assert.equal(status, 422);
    assert.equal(body.error, 'INVALID_SCHEDULE');
  });

  test('fulfills an MSI installment exactly once', async () => {
    const plan = await request('POST', '/schedules', {
      type: 'INSTALLMENT', idempotencyKey: 'e2e:msi-tv', accountId: CARD_ACCOUNT, concept: 'TV', status: 'ACTIVE',
      startsOn: '2026-12-01', installment: { totalAtoms: mxn(3_000), installmentCount: 3 },
      occurrences: [1, 2, 3].map((n) => ({ sequenceNo: n, dueOn: `2027-0${n}-05`, expectedAtoms: mxn(1_000) })),
    });
    assert.equal(plan.status, 201);
    const installment = (key: string) => ({
      type: 'PURCHASE', effectiveDate: '2026-12-05', description: 'TV (1/3)', idempotencyKey: key,
      fulfillsOccurrenceId: plan.body.occurrences[0].id,
      entries: [
        { ledgerAccountId: ACCOUNT.expense, amountAtoms: mxn(1_000), categoryId: '00000000-0000-7000-8000-000000000410' },
        { ledgerAccountId: ACCOUNT.card, amountAtoms: mxn(-1_000), cardCycleId: CYCLE.dec },
      ],
    });
    assert.equal((await post(installment('e2e:tv-1'))).status, 201);
    const twice = await post(installment('e2e:tv-1-again'));
    assert.equal(twice.status, 409);
    assert.equal(twice.body.error, 'OCCURRENCE_NOT_SCHEDULED');

    const schedules = await request('GET', '/schedules');
    const tv = schedules.body.find((s: { concept: string }) => s.concept === 'TV');
    assert.deepEqual([tv.fulfilled, tv.pending, tv.pending_atoms], [1, 2, mxn(2_000)]);

    const debt = await request('GET', '/reports/debt?from=2026-12-05&to=2026-12-05');
    assert.equal(debt.body[0].deferred, mxn(1_000)); // the MSI category is tagged INSTALLMENT
  });
});

describe('scheduled charges', () => {
  const SAM = '00000000-0000-7000-8000-000000000102';
  const occurrences = async (concept: string) =>
    (await request('GET', '/occurrences')).body.filter((o: { concept: string }) => o.concept === concept);

  test('schedules MSI installments on the purchase date and the first day of each next cycle', async () => {
    const plan = await request('POST', '/schedules', {
      type: 'INSTALLMENT', idempotencyKey: 'e2e:msi-phone', accountId: CARD_ACCOUNT, concept: 'Phone', status: 'ACTIVE',
      startsOn: '2027-03-10', installment: { totalAtoms: mxn(1_000), installmentCount: 3 },
    });
    assert.equal(plan.status, 201);
    const phone = await occurrences('Phone');
    // The card closes on the 5th: the cycle of March 10 closes April 5, so the next installment is April 6.
    assert.deepEqual(phone.map((o: { due_on: string; expected_atoms: string }) => [o.due_on, o.expected_atoms]),
      [['2027-03-10', '3333300'], ['2027-04-06', '3333300'], ['2027-05-06', '3333400']]); // whole cents, the last absorbs the rest
  });

  test('charges the MSI due once and leaves fixed charges waiting', async () => {
    for (const [key, concept, amount, autoPay, shared] of [['e2e:fixed-music', 'Music', 200, true, true], ['e2e:fixed-power', 'Power', 500, false, false]] as const) {
      const created = await request('POST', '/schedules', {
        type: 'RECURRING', idempotencyKey: key, accountId: CARD_ACCOUNT, concept, status: 'ACTIVE', startsOn: '2027-03-01',
        recurring: {
          direction: 'OUTFLOW', expectedAtoms: mxn(amount), cadence: 'MONTHLY', expectedDay: concept === 'Music' ? 15 : 5, autoPay,
          ...(shared ? { sharedWithPartyId: SAM, shareNumerator: 1, shareDenominator: 2 } : {}),
        },
      });
      assert.equal(created.status, 201);
    }
    const first = await request('POST', '/schedules/charge-due', { until: '2027-04-20' });
    assert.equal(first.status, 200);
    assert.equal(first.body.generated, 4); // Music and Power, March and April
    // Also the TV plan from before: its installments of February and March were due.
    assert.deepEqual(first.body.charged.map((c: { concept: string; due_on: string }) => `${c.concept} ${c.due_on}`),
      ['TV 2027-02-05', 'TV 2027-03-05', 'Phone 2027-03-10', 'Phone 2027-04-06']);
    // Music is charged by the bank (auto-pay): it waits to be confirmed, like Power waits to be paid.
    assert.deepEqual(first.body.waiting.map((o: { concept: string; due_on: string }) => `${o.concept} ${o.due_on}`),
      ['Power 2027-03-05', 'Music 2027-03-15', 'Power 2027-04-05', 'Music 2027-04-15']);

    const again = await request('POST', '/schedules/charge-due', { until: '2027-04-20' });
    assert.deepEqual([again.body.generated, again.body.charged.length], [0, 0]);
  });

  test('confirms an automatic fixed charge as it happened, split with whoever shares it', async () => {
    const [march, april] = (await occurrences('Music')).filter((o: { due_on: string }) => o.due_on <= '2027-04-15');
    const confirmed = await request('POST', `/occurrences/${march.id}/confirm`, {});
    assert.equal(confirmed.status, 201);
    const music = (await request('GET', `/transactions/${confirmed.body.transactionId}`)).body;
    assert.equal(music.effective_date, '2027-03-15');
    assert.deepEqual(music.entries.map((e: { amount_atoms: string }) => e.amount_atoms), [mxn(100), mxn(100), mxn(-200)]); // Sam pays half
    const retried = await request('POST', `/occurrences/${march.id}/confirm`, {});
    assert.deepEqual([retried.status, retried.body.transactionId], [200, confirmed.body.transactionId]);

    // April's was declined on the card and paid later from the debit account, for a bit more.
    const paid = await request('POST', `/occurrences/${april.id}/confirm`, { date: '2027-04-18', accountId: DEBIT_ACCOUNT, amountAtoms: mxn(220) });
    const debit = (await request('GET', `/transactions/${paid.body.transactionId}`)).body;
    assert.deepEqual([debit.transaction_type, debit.effective_date], ['CASH_EXPENSE', '2027-04-18']);
    assert.deepEqual(debit.entries.map((e: { ledger_account_id: string; amount_atoms: string }) => [e.ledger_account_id, e.amount_atoms]),
      [[ACCOUNT.expense, mxn(110)], [ACCOUNT.samReceivable, mxn(110)], [ACCOUNT.available, mxn(-220)]]);

    const unknown = await request('POST', '/occurrences/00000000-0000-7000-8000-000000009999/confirm', {});
    assert.equal(unknown.status, 404);
  });

  test('links a fixed charge paid by hand, with any account', async () => {
    const paid = await post({
      type: 'CASH_EXPENSE', effectiveDate: '2027-03-06', description: 'Power bill', idempotencyKey: 'e2e:power-march',
      entries: [{ ledgerAccountId: ACCOUNT.expense, amountAtoms: mxn(480) }, { ledgerAccountId: ACCOUNT.available, amountAtoms: mxn(-480) }],
    });
    const march = (await occurrences('Power')).find((o: { due_on: string }) => o.due_on === '2027-03-05');
    const linked = await request('PATCH', `/transactions/${paid.body.transactionId}`, { fulfillsOccurrenceId: march.id });
    assert.equal(linked.status, 200);
    assert.equal(linked.body.fulfills_occurrence_id, march.id);
    const twice = await request('PATCH', `/transactions/${paid.body.transactionId}`, { fulfillsOccurrenceId: march.id });
    assert.equal(twice.status, 422);
  });

  test('reports what is pending on a date', async () => {
    const { status, body } = await request('GET', '/reports/pending?asOf=2027-04-10');
    assert.equal(status, 200);
    assert.equal(body.until, '2027-04-25');
    // The statement that closed April 5 (Phone and Music) is due April 25.
    assert.ok(body.statements.some((s: { closes_on: string; due_on: string }) => s.closes_on === '2027-04-05' && s.due_on === '2027-04-25'));
    assert.deepEqual(body.to_charge, []); // charge-due ran up to April 20
    assert.deepEqual(body.to_confirm, []); // both Music charges were confirmed
    // March's power bill was paid by hand; April's is still open.
    assert.deepEqual(body.to_pay_by_hand.map((o: { concept: string; due_on: string }) => `${o.concept} ${o.due_on}`), ['Power 2027-04-05']);
    responses.pendingReport.parse(body);
  });

  test('cancels a plan: what is not paid yet is never charged', async () => {
    const phone = (await occurrences('Phone'))[0];
    assert.equal((await request('POST', `/schedules/${phone.schedule_id}/cancel`, {})).status, 200);
    const later = await request('POST', '/schedules/charge-due', { until: '2027-06-30' });
    assert.ok(!later.body.charged.some((c: { concept: string }) => c.concept === 'Phone'));
    assert.deepEqual((await occurrences('Phone')).map((o: { state: string }) => o.state), ['FULFILLED', 'FULFILLED', 'CANCELLED']);
  });
});

describe('corrections', () => {
  const find = async (key: string, all = true) =>
    (await request('GET', `/transactions?limit=200${all ? '&includeReversed=true' : ''}`)).body.find((t: { idempotency_key: string }) => t.idempotency_key === key);

  test('reverses a transaction on its own date and reopens the installment it paid', async () => {
    const original = await find('e2e:tv-1');
    const first = await request('POST', `/transactions/${original.id}/reverse`, {});
    assert.equal(first.status, 201);
    const again = await request('POST', `/transactions/${original.id}/reverse`, {});
    assert.equal(again.status, 200);
    assert.equal(again.body.transactionId, first.body.transactionId);

    const reversal = (await request('GET', `/transactions/${first.body.transactionId}`)).body;
    assert.equal(reversal.reversal_of_id, original.id);
    assert.equal(reversal.effective_date, original.effective_date);
    assert.equal(reversal.description, 'Reversal of: TV (1/3)');
    assert.deepEqual(reversal.entries.map((e: { amount_atoms: string }) => e.amount_atoms), [mxn(-1_000), mxn(1_000)]);

    // charge-due paid installments 2 and 3; reversing the first leaves it pending.
    const tv = (await request('GET', '/schedules')).body.find((s: { concept: string }) => s.concept === 'TV');
    assert.deepEqual([tv.fulfilled, tv.pending], [2, 1]);
    const debt = await request('GET', '/reports/debt?from=2026-12-05&to=2026-12-05');
    assert.equal(debt.body[0].deferred, '0');
  });

  test('hides reversed pairs unless asked for', async () => {
    assert.equal(await find('e2e:tv-1', false), undefined);
    assert.equal(await find('reversal:' + (await find('e2e:tv-1')).id, false), undefined);
    assert.ok((await find('e2e:tv-1')).reversed_by_id);
  });

  test('does not reverse a reversal', async () => {
    const reversal = await find('reversal:' + (await find('e2e:tv-1')).id);
    const { status, body } = await request('POST', `/transactions/${reversal.id}/reverse`, {});
    assert.equal(status, 409);
    assert.equal(body.error, 'CANNOT_REVERSE');
  });

  test('charges a reversed installment again', async () => {
    const tv = (await request('GET', '/schedules')).body.find((s: { concept: string }) => s.concept === 'TV');
    const second = await find(`schedule:${tv.id}#2`);
    assert.equal((await request('POST', `/transactions/${second.id}/reverse`, {})).status, 201);

    // Installment 1 (reversed before) and 2 are pending again: each is charged under a new key.
    const charged = await request('POST', '/schedules/charge-due', { until: '2027-04-20' });
    assert.deepEqual(charged.body.charged.map((c: { concept: string; due_on: string; created: boolean }) => `${c.concept} ${c.due_on} ${c.created}`),
      ['TV 2027-01-05 true', 'TV 2027-02-05 true']);
    assert.ok(await find(`schedule:${tv.id}#1/1`));
    assert.ok(await find(`schedule:${tv.id}#2/1`));
    const after = (await request('GET', '/schedules')).body.find((s: { concept: string }) => s.concept === 'TV');
    assert.deepEqual([after.status, after.fulfilled, after.pending], ['COMPLETED', 3, 0]);

    const again = await request('POST', '/schedules/charge-due', { until: '2027-04-20' });
    assert.equal(again.body.charged.length, 0);
  });

  test('corrects an installment: the corrected version pays it and the plan stays completed', async () => {
    const tv = (await request('GET', '/schedules')).body.find((s: { concept: string }) => s.concept === 'TV');
    const third = (await request('GET', `/transactions/${(await find(`schedule:${tv.id}#3`)).id}`)).body;
    const { status, body } = await request('POST', `/transactions/${third.id}/correct`, { transaction: {
      type: third.transaction_type, effectiveDate: third.effective_date, description: 'TV (3/3) corrected', idempotencyKey: 'e2e:tv-3-corrected',
      fulfillsOccurrenceId: third.fulfills_occurrence_id,
      entries: third.entries.map((e: { ledger_account_id: string; amount_atoms: string; category_id: string | null; card_cycle_id: string | null }) => ({
        ledgerAccountId: e.ledger_account_id, amountAtoms: e.amount_atoms,
        ...(e.category_id ? { categoryId: e.category_id } : {}), ...(e.card_cycle_id ? { cardCycleId: e.card_cycle_id } : {}),
      })),
    } });
    assert.equal(status, 201);
    assert.equal((await request('GET', `/transactions/${body.transactionId}`)).body.fulfills_occurrence_id, third.fulfills_occurrence_id);
    const after = (await request('GET', '/schedules')).body.find((s: { concept: string }) => s.concept === 'TV');
    assert.deepEqual([after.status, after.fulfilled, after.pending], ['COMPLETED', 3, 0]);
  });

  test('does not link a reversed transaction to what it pays', async () => {
    const power = (await request('GET', '/occurrences')).body.find((o: { concept: string; state: string }) => o.concept === 'Power' && o.state === 'SCHEDULED');
    const reversed = await find('e2e:tv-1');
    const { status, body } = await request('PATCH', `/transactions/${reversed.id}`, { fulfillsOccurrenceId: power.id });
    assert.equal(status, 422);
    assert.equal(body.error, 'INVALID_EDIT');
  });

  test('edits what describes a transaction and the statement a payment applies to', async () => {
    const purchase = await find('e2e:groceries');
    assert.equal((await request('PATCH', `/transactions/${purchase.id}`, {
      description: 'Súper con Sam (editado)', lines: [{ lineNo: 1, categoryId: CATEGORY.household }],
    })).status, 200);
    const edited = (await request('GET', `/transactions/${purchase.id}`)).body;
    assert.equal(edited.description, 'Súper con Sam (editado)');
    assert.equal(edited.entries[0].category_id, CATEGORY.household);
    assert.ok(edited.edited_at);

    const payment = await find('e2e:payment');
    assert.equal((await request('PATCH', `/transactions/${payment.id}`, { lines: [{ lineNo: 2, cardCycleId: CYCLE.nov }] })).status, 200);
    const rejected = await request('PATCH', `/transactions/${purchase.id}`, { lines: [{ lineNo: 4, cardCycleId: CYCLE.nov }] });
    assert.equal(rejected.status, 422);
    assert.equal(rejected.body.error, 'INVALID_EDIT');
  });

  test('corrects an amount: reversal plus the right version', async () => {
    const salary = await find('e2e:salary');
    const before = (await request('GET', '/balances')).body.find((b: { code: string }) => b.code === 'asset:cash:test:available').balance_atoms;
    const { status, body } = await request('POST', `/transactions/${salary.id}/correct`, { transaction: {
      type: 'INCOME', effectiveDate: '2026-11-15', description: 'Quincena', idempotencyKey: 'e2e:salary-corrected',
      entries: [{ ledgerAccountId: ACCOUNT.available, amountAtoms: mxn(16_000) }, { ledgerAccountId: ACCOUNT.salary, amountAtoms: mxn(-16_000) }],
    } });
    assert.equal(status, 201);
    assert.ok(body.reversalId);
    const visible = (await request('GET', '/transactions?limit=200')).body.filter((t: { description: string }) => t.description === 'Quincena');
    assert.deepEqual(visible.map((t: { amount_atoms: string }) => t.amount_atoms), [mxn(16_000)]);
    const after = (await request('GET', '/balances')).body.find((b: { code: string }) => b.code === 'asset:cash:test:available').balance_atoms;
    assert.equal(BigInt(after) - BigInt(before), BigInt(mxn(1_000)));
  });

  test('leaves the original untouched when the corrected version is invalid', async () => {
    const purchase = await find('e2e:groceries');
    const { status, body } = await request('POST', `/transactions/${purchase.id}/correct`, { transaction: {
      type: 'PURCHASE', effectiveDate: '2026-11-10', description: 'Súper', idempotencyKey: 'e2e:groceries-bad-fix',
      entries: [{ ledgerAccountId: ACCOUNT.expense, amountAtoms: mxn(900) }, { ledgerAccountId: ACCOUNT.card, amountAtoms: mxn(-1_000) }],
    } });
    assert.equal(status, 422);
    assert.equal(body.error, 'UNBALANCED');
    assert.equal((await find('e2e:groceries')).reversed_by_id, null);
  });
});

describe('contract', () => {
  // Every read endpoint answers with the shape @monedero/contract promises its clients.
  const endpoints = [
    ['/ledger-accounts', responses.ledgerAccount],
    ['/parties', responses.party],
    ['/categories', responses.category],
    ['/accounts', responses.account],
    [`/cards/${CARD_ACCOUNT}/cycles`, responses.cardCycle],
    ['/transactions?limit=5', responses.transactionSummary],
    ['/schedules', responses.scheduleSummary],
    ['/balances', responses.balance],
    ['/spending?month=2026-11', responses.spending],
    ['/reports/cash', responses.cashReportRow],
    ['/reports/debt', responses.debtReportRow],
  ] as const;

  for (const [path, schema] of endpoints) {
    test(`GET ${path}`, async () => {
      const { status, body } = await request('GET', path);
      assert.equal(status, 200);
      assert.ok(body.length > 0, 'the November story should leave data to check');
      schema.array().parse(body);
    });
  }

  test('GET /transactions/:id', async () => {
    const [latest] = (await request('GET', '/transactions?limit=1')).body;
    responses.transactionDetail.parse((await request('GET', `/transactions/${latest.id}`)).body);
  });
});

describe('ledger rules', () => {
  test('rejects a cycle of another card', async () => {
    const other = await request('POST', '/accounts', { name: 'Tarjeta E2E', type: 'CREDIT_CARD', creditLimitAtoms: mxn(30_000), closingDay: 3, paymentWindowDays: 20 });
    const { status, body } = await post({
      type: 'PURCHASE', effectiveDate: '2026-11-20', description: 'Wrong cycle', idempotencyKey: 'e2e:other-card-cycle',
      entries: [{ ledgerAccountId: ACCOUNT.expense, amountAtoms: mxn(100) }, { ledgerAccountId: other.body.ledgerAccountId, amountAtoms: mxn(-100), cardCycleId: CYCLE.nov }],
    });
    assert.equal(status, 422);
    assert.equal(body.error, 'INVALID_CYCLE');
  });

  test('rejects a cycle on a line that is not a card', async () => {
    const { status, body } = await post({
      type: 'PURCHASE', effectiveDate: '2026-11-20', description: 'Cycle on expense', idempotencyKey: 'e2e:expense-cycle',
      entries: [{ ledgerAccountId: ACCOUNT.expense, amountAtoms: mxn(100), cardCycleId: CYCLE.nov }, { ledgerAccountId: ACCOUNT.card, amountAtoms: mxn(-100) }],
    });
    assert.equal(status, 422);
    assert.equal(body.error, 'INVALID_CYCLE');
  });

  test('rejects a card payment that does not name its cycle', async () => {
    const { status, body } = await post({
      type: 'CARD_PAYMENT', effectiveDate: '2026-11-20', description: 'Payment without cycle', idempotencyKey: 'e2e:payment-no-cycle',
      entries: [{ ledgerAccountId: ACCOUNT.card, amountAtoms: mxn(100) }, { ledgerAccountId: ACCOUNT.available, amountAtoms: mxn(-100) }],
    });
    assert.equal(status, 422);
    assert.equal(body.error, 'INVALID_CYCLE');
  });

  test('pages transactions newest first', async () => {
    const first = (await request('GET', '/transactions?limit=2')).body;
    const second = (await request('GET', '/transactions?limit=2&offset=2')).body;
    assert.equal(first.length, 2);
    assert.equal(second.length, 2);
    assert.ok(second[0].effective_date <= first[1].effective_date);
    assert.ok(!second.some((row: { id: string }) => first.some((other: { id: string }) => other.id === row.id)));
  });

  test('says whose a receivable is', async () => {
    const accounts = (await request('GET', '/ledger-accounts')).body;
    const sam = accounts.find((a: { code: string }) => a.code === 'asset:receivable:sam');
    assert.equal(sam.party_id, '00000000-0000-7000-8000-000000000102');
  });

  test('rejects an unbalanced transaction', async () => {
    const { status, body } = await post({
      type: 'CASH_EXPENSE', effectiveDate: '2026-11-12', description: 'Café', idempotencyKey: 'e2e:unbalanced',
      entries: [{ ledgerAccountId: ACCOUNT.expense, amountAtoms: mxn(50) }, { ledgerAccountId: ACCOUNT.available, amountAtoms: mxn(-40) }],
    });
    assert.equal(status, 422);
    assert.equal(body.error, 'UNBALANCED');
  });

  test('does not duplicate a retried request', async () => {
    const coffee = {
      type: 'CASH_EXPENSE', effectiveDate: '2026-11-12', description: 'Café', idempotencyKey: 'e2e:coffee',
      entries: [{ ledgerAccountId: ACCOUNT.expense, amountAtoms: mxn(50) }, { ledgerAccountId: ACCOUNT.available, amountAtoms: mxn(-50) }],
    };
    const first = await post(coffee);
    const retry = await post(coffee);
    assert.equal(first.status, 201);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.transactionId, first.body.transactionId);
  });

  test('rejects a bank line that was already recorded', async () => {
    const { status, body } = await post({
      type: 'PURCHASE', effectiveDate: '2026-11-10', description: 'Súper (reimportado)', idempotencyKey: 'e2e:groceries-again',
      entries: [
        { ledgerAccountId: ACCOUNT.expense, amountAtoms: mxn(1_000) },
        { ledgerAccountId: ACCOUNT.card, amountAtoms: mxn(-1_000), cardCycleId: CYCLE.dec, externalRef: 'REF-7731' },
      ],
    });
    assert.equal(status, 409);
    assert.equal(body.error, 'DUPLICATE_EXTERNAL_REF');
  });

  test('rejects posting to a parent account', async () => {
    const { status, body } = await post({
      type: 'CORRECTION', effectiveDate: '2026-11-16', description: 'Ajuste', idempotencyKey: 'e2e:parent-account',
      entries: [
        { ledgerAccountId: '00000000-0000-7000-8000-000000000301', amountAtoms: mxn(10) },
        { ledgerAccountId: ACCOUNT.opening, amountAtoms: mxn(-10) },
      ],
    });
    assert.equal(status, 422);
    assert.equal(body.error, 'ACCOUNT_NOT_POSTABLE');
  });
});

describe('projection', () => {
  const projectionOn = async (asOf: string) => {
    const { status, body } = await request('GET', `/reports/projection?asOf=${asOf}&until=2027-08-31`);
    assert.equal(status, 200);
    return responses.projection.parse(body);
  };

  test('projects pending fixed charges onto the cycles they will land on, and fortnights from expected salaries', async () => {
    for (const [key, day] of [['e2e:salary-15', 15], ['e2e:salary-31', 31]] as const) {
      const created = await request('POST', '/schedules', {
        type: 'RECURRING', idempotencyKey: key, accountId: DEBIT_ACCOUNT, concept: 'Salary', status: 'ACTIVE', startsOn: '2027-07-01',
        recurring: { direction: 'INFLOW', expectedAtoms: mxn(10_000), cadence: 'MONTHLY', expectedDay: day },
      });
      assert.equal(created.status, 201);
    }
    const body = await projectionOn('2027-07-01');

    // Power (April to June, never paid) and Music (May and June, never confirmed) are
    // still pending: they happen now, in the cycle closing July 5, with July's Power.
    const july = body.cycles.find((c) => c.closes_on === '2027-07-05');
    assert.equal(july?.fixed_atoms, mxn(2_400));
    assert.equal(BigInt(july?.total_atoms ?? 0), BigInt(july?.recorded_atoms ?? 0) + BigInt(mxn(2_400)));
    // July's Music and August's Power land on the next one, which does not exist yet.
    const august = body.cycles.find((c) => c.closes_on === '2027-08-05');
    assert.deepEqual([august?.cycle_id, august?.fixed_atoms, august?.total_atoms], [null, mxn(700), mxn(700)]);

    // The current fortnight started with the last salary received; each expected one starts another.
    assert.deepEqual(body.fortnights.map((f) => [f.starts_on, f.ends_on, f.projected]), [
      ['2026-11-15', '2027-07-14', false], ['2027-07-15', '2027-07-30', true], ['2027-07-31', '2027-08-14', true],
      ['2027-08-15', '2027-08-30', true], ['2027-08-31', '2027-08-31', true],
    ]);
    // Each statement is paid in the fortnight holding the day before it is due.
    const paidIn = (closesOn: string) => body.fortnights.find((f) => f.card_payments.some((p) => p.closes_on === closesOn))?.starts_on;
    assert.deepEqual([paidIn('2027-07-05'), paidIn('2027-08-05')], ['2027-07-15', '2027-08-15']);
    body.fortnights.forEach((f, i) => {
      assert.equal(BigInt(f.left_atoms), BigInt(f.opening_atoms) + BigInt(f.income_atoms) - BigInt(f.card_payments_atoms) - BigInt(f.fixed_atoms) - BigInt(f.budget_atoms) - BigInt(f.settlements_atoms));
      if (i > 0) assert.equal(f.opening_atoms, body.fortnights[i - 1]?.left_atoms);
    });
    assert.deepEqual(body.fortnights.slice(1).map((f) => f.income_atoms), [mxn(10_000), mxn(10_000), mxn(10_000), mxn(10_000)]);
  });

  test('does not expect a salary already received, even a day early', async () => {
    assert.equal((await post({
      type: 'INCOME', effectiveDate: '2027-07-14', description: 'Quincena', idempotencyKey: 'e2e:salary-july',
      entries: [{ ledgerAccountId: ACCOUNT.available, amountAtoms: mxn(10_500) }, { ledgerAccountId: ACCOUNT.salary, amountAtoms: mxn(-10_500) }],
    })).status, 201);
    const body = await projectionOn('2027-07-14');
    assert.deepEqual(body.fortnights.map((f) => f.starts_on), ['2027-07-14', '2027-07-31', '2027-08-15', '2027-08-31']);
    assert.equal(body.fortnights[0]?.income_atoms, '0');
  });
});

describe('cancelling an MSI purchase', () => {
  const plan = async (key: string, concept: string, total: number, installments: number) => {
    const created = await request('POST', '/schedules', {
      type: 'INSTALLMENT', idempotencyKey: key, accountId: CARD_ACCOUNT, concept, status: 'ACTIVE', startsOn: '2027-09-10',
      installment: { totalAtoms: mxn(total), installmentCount: installments },
    });
    assert.equal(created.status, 201);
    return created.body.scheduleId as string;
  };
  const states = async (concept: string) => (await request('GET', '/occurrences')).body
    .filter((o: { concept: string }) => o.concept === concept).map((o: { state: string }) => o.state);
  const amounts = async (id: string | null) => (await request('GET', `/transactions/${id}`)).body.entries.map((e: { amount_atoms: string }) => e.amount_atoms);

  test('keeps the installments when the bank refunds the purchase and goes on charging them', async () => {
    const laptop = await plan('e2e:msi-laptop', 'Laptop', 3_000, 3);
    await request('POST', '/schedules/charge-due', { until: '2027-10-10' }); // installments 1 and 2

    const { status, body } = await request('POST', `/schedules/${laptop}/cancel-purchase`, { mode: 'KEEP_INSTALLMENTS', date: '2027-10-12' });
    assert.equal(status, 201);
    assert.deepEqual([body.status, body.cancelledOccurrences, body.settleTransactionId], ['ACTIVE', 0, null]);
    const refund = (await request('GET', `/transactions/${body.refundTransactionId}`)).body;
    assert.deepEqual([refund.transaction_type, refund.effective_date], ['REFUND', '2027-10-12']);
    assert.deepEqual(refund.entries.map((e: { amount_atoms: string }) => e.amount_atoms), [mxn(3_000), mxn(-3_000)]);
    assert.deepEqual(await states('Laptop'), ['FULFILLED', 'FULFILLED', 'SCHEDULED']);

    const again = await request('POST', `/schedules/${laptop}/cancel-purchase`, { mode: 'KEEP_INSTALLMENTS', date: '2027-10-12' });
    assert.deepEqual([again.status, again.body.refundTransactionId], [200, body.refundTransactionId]);
  });

  test('settles the installments left at once and ends the plan', async () => {
    const console = await plan('e2e:msi-console', 'Console', 1_200, 4);
    await request('POST', '/schedules/charge-due', { until: '2027-10-10' }); // installments 1 and 2

    const { status, body } = await request('POST', `/schedules/${console}/cancel-purchase`, { mode: 'SETTLE', date: '2027-10-12' });
    assert.equal(status, 201);
    assert.deepEqual([body.status, body.cancelledOccurrences], ['CANCELLED', 2]);
    assert.deepEqual(await amounts(body.refundTransactionId), [mxn(1_200), mxn(-1_200)]);
    assert.deepEqual(await amounts(body.settleTransactionId), [mxn(600), mxn(-600)]); // the two installments left
    assert.deepEqual(await states('Console'), ['FULFILLED', 'FULFILLED', 'CANCELLED', 'CANCELLED']);
    // The refund and the charge land on the same statement and net out in the MSI column.
    const lines = await Promise.all([body.refundTransactionId, body.settleTransactionId].map(async (id: string) =>
      (await request('GET', `/transactions/${id}`)).body.entries.find((e: { card_cycle_id: string | null }) => e.card_cycle_id).card_cycle_id));
    assert.equal(lines[0], lines[1]);

    const again = await request('POST', `/schedules/${console}/cancel-purchase`, { mode: 'SETTLE', date: '2027-10-12' });
    assert.deepEqual([again.status, again.body.settleTransactionId], [200, body.settleTransactionId]);
    const charged = await request('POST', '/schedules/charge-due', { until: '2027-12-31' });
    assert.ok(!charged.body.charged.some((c: { concept: string }) => c.concept === 'Console'));
  });

  test('just stops tracking a plan without a refund', async () => {
    const headphones = await plan('e2e:msi-headphones', 'Headphones', 400, 2);
    const { status, body } = await request('POST', `/schedules/${headphones}/cancel-purchase`, { mode: 'UNTRACK', date: '2027-10-20' });
    assert.equal(status, 201);
    assert.deepEqual([body.status, body.cancelledOccurrences, body.refundTransactionId], ['CANCELLED', 2, null]);
    assert.deepEqual(await states('Headphones'), ['CANCELLED', 'CANCELLED']);
    const settled = await request('POST', `/schedules/${headphones}/cancel-purchase`, { mode: 'SETTLE', date: '2027-10-20' });
    assert.equal(settled.status, 422);
  });
});

describe('bad requests', () => {
  const rejected = async (method: string, path: string, body: unknown, status: number, error: string) => {
    const response = await request(method, path, body);
    assert.deepEqual([response.status, response.body.error], [status, error], JSON.stringify(response.body));
    responses.apiError.parse(response.body);
    return response.body.message as string;
  };

  test('answer 400 with the fields that are wrong, in the shape of every other error', async () => {
    assert.match(await rejected('GET', '/spending?month=2026-13', undefined, 400, 'INVALID_REQUEST'), /month/);
    assert.match(await rejected('GET', '/transactions/not-a-uuid', undefined, 400, 'INVALID_REQUEST'), /id/);
    await rejected('POST', '/transactions/not-a-uuid/reverse', {}, 400, 'INVALID_REQUEST');
    await rejected('GET', '/cards/not-a-uuid/cycles', undefined, 400, 'INVALID_REQUEST');
    await rejected('POST', '/transactions', {
      type: 'PURCHASE', effectiveDate: '2027-01-01', description: 'Too much', idempotencyKey: 'e2e:too-much',
      entries: [{ ledgerAccountId: ACCOUNT.expense, amountAtoms: '99999999999999999999' }, { ledgerAccountId: ACCOUNT.card, amountAtoms: '-99999999999999999999' }],
    }, 400, 'INVALID_REQUEST');
  });

  test('reject a cycle with its dates out of order, of an unknown card, or overlapping another', async () => {
    await rejected('POST', '/card-cycles', { accountId: CARD_ACCOUNT, startsOn: '2028-02-10', closesOn: '2028-02-05', dueOn: '2028-02-25' }, 400, 'INVALID_REQUEST');
    await rejected('POST', '/card-cycles', { accountId: ACCOUNT.expense, startsOn: '2028-01-06', closesOn: '2028-02-05', dueOn: '2028-02-25' }, 422, 'UNKNOWN_ACCOUNT');
    assert.match(await rejected('POST', '/card-cycles', { accountId: CARD_ACCOUNT, startsOn: '2026-11-10', closesOn: '2026-11-12', dueOn: '2026-12-02' }, 422, 'INVALID_CYCLE'), /overlaps/);
  });

  test('reject a schedule that ends before it starts, splits into empty installments, or shares without saying how much', async () => {
    const schedule = (key: string, over: object) => ({
      type: 'RECURRING', idempotencyKey: key, accountId: CARD_ACCOUNT, concept: 'Bad', status: 'ACTIVE', startsOn: '2028-01-01',
      recurring: { direction: 'OUTFLOW', expectedAtoms: mxn(100), cadence: 'MONTHLY' }, ...over,
    });
    await rejected('POST', '/schedules', schedule('e2e:bad-end', { endsOn: '2027-12-01' }), 400, 'INVALID_REQUEST');
    await rejected('POST', '/schedules', schedule('e2e:bad-share', {
      recurring: { direction: 'OUTFLOW', expectedAtoms: mxn(100), cadence: 'MONTHLY', sharedWithPartyId: '00000000-0000-7000-8000-000000000102' },
    }), 400, 'INVALID_REQUEST');
    await rejected('POST', '/schedules', schedule('e2e:bad-msi', {
      type: 'INSTALLMENT', recurring: undefined, installment: { totalAtoms: '2', installmentCount: 3 },
    }), 400, 'INVALID_REQUEST');
  });

  test('reject an alias another card already goes by', async () => {
    const card = (name: string, aliases: { alias: string; sourceSystem: string }[]) =>
      request('POST', '/accounts', { name, type: 'CREDIT_CARD', closingDay: 1, paymentWindowDays: 20, aliases });
    await card('Alias One', [{ alias: 'the one', sourceSystem: 'bank' }]);
    const other = await card('Alias Two', []);
    assert.match(await rejected('PATCH', `/accounts/${other.body.financialAccountId}`, { addAliases: [{ alias: 'the one', sourceSystem: 'bank' }] }, 409, 'DUPLICATE_ALIAS'), /the one/);
  });
});

describe('budget', () => {
  test('counts discretionary spending by the month statements close, and cash by its date', async () => {
    const set = await request('POST', '/budgets', { startsOn: '2027-07', discretionaryAtoms: mxn(1_000), alertAtoms: mxn(100_000) });
    assert.equal(set.status, 201);
    // Bought July 20: on the statement closing August 5, so it is August's spending.
    assert.equal((await post({
      type: 'PURCHASE', effectiveDate: '2027-07-20', description: 'Dinner', idempotencyKey: 'e2e:budget-card',
      entries: [{ ledgerAccountId: ACCOUNT.expense, amountAtoms: mxn(300) }, { ledgerAccountId: ACCOUNT.card, amountAtoms: mxn(-300) }],
    })).status, 201);
    assert.equal((await post({
      type: 'CASH_EXPENSE', effectiveDate: '2027-08-10', description: 'Market', idempotencyKey: 'e2e:budget-cash',
      entries: [{ ledgerAccountId: ACCOUNT.expense, amountAtoms: mxn(100) }, { ledgerAccountId: ACCOUNT.available, amountAtoms: mxn(-100) }],
    })).status, 201);

    const before = responses.budgetMonth.array().parse((await request('GET', '/reports/budget?from=2027-08&to=2027-08')).body)[0];
    // An adjustment (category tagged NOT_BUDGETED) counts in neither the spending nor the total.
    assert.equal((await post({
      type: 'CASH_EXPENSE', effectiveDate: '2027-08-12', description: 'Adjustment', idempotencyKey: 'e2e:budget-adjustment',
      entries: [
        { ledgerAccountId: ACCOUNT.expense, amountAtoms: mxn(5_000), categoryId: '00000000-0000-7000-8000-000000000411' },
        { ledgerAccountId: ACCOUNT.available, amountAtoms: mxn(-5_000) },
      ],
    })).status, 201);

    const { status, body } = await request('GET', '/reports/budget?from=2027-08&to=2027-08');
    assert.equal(status, 200);
    const [august] = responses.budgetMonth.array().parse(body);
    assert.deepEqual([august?.discretionary_spent_atoms, august?.remaining_atoms], [mxn(400), mxn(600)]);
    assert.equal(august?.total_atoms, before?.total_atoms);
    // Fixed charges are not discretionary, but count in the month's total.
    assert.ok(BigInt(august?.total_atoms ?? 0) >= BigInt(mxn(400)));
  });

  test('pays what is left of the budget in a fortnight of the projection, and warns past the alert', async () => {
    const projection = responses.projection.parse((await request('GET', '/reports/projection?asOf=2027-08-01&until=2027-09-30')).body);
    const august = projection.budgets.find((b) => b.month === '2027-08');
    assert.equal(august?.remaining_atoms, mxn(600));
    assert.equal(august?.over_alert, false);
    const paidIn = projection.fortnights.find((f) => f.budget.some((b) => b.month === '2027-08'));
    assert.ok(paidIn && paidIn.starts_on <= (august?.pays_on ?? '') && (august?.pays_on ?? '') <= paidIn.ends_on);
    assert.ok(BigInt(paidIn.budget_atoms) >= BigInt(mxn(600)));

    // A new rule from August: a low alert, so August's total passes it; July keeps the first rule.
    assert.equal((await request('POST', '/budgets', { startsOn: '2027-08', discretionaryAtoms: mxn(1_000), alertAtoms: mxn(1) })).status, 201);
    const again = responses.projection.parse((await request('GET', '/reports/projection?asOf=2027-07-01&until=2027-09-30')).body);
    assert.deepEqual(again.budgets.map((b) => [b.month, b.alert_atoms, b.over_alert]),
      [['2027-07', mxn(100_000), false], ['2027-08', mxn(1), true], ['2027-09', mxn(1), true]]);

    const changed = await request('POST', '/budgets', { startsOn: '2027-08', discretionaryAtoms: mxn(2_000), alertAtoms: mxn(1) });
    assert.equal(changed.status, 200);
    assert.deepEqual((await request('GET', '/budgets')).body.map((b: { starts_on: string; discretionary_atoms: string }) => [b.starts_on, b.discretionary_atoms]),
      [['2027-07', mxn(1_000)], ['2027-08', mxn(2_000)]]);
  });
});

describe('simulations', () => {
  const projectionWith = async (scenarios?: string) => responses.projection.parse((await request('GET',
    `/reports/projection?asOf=2027-09-01&until=2027-12-31${scenarios ? `&scenarios=${scenarios}` : ''}`)).body);
  const motorcycle = async () => (await request('GET', '/scenarios')).body.find((s: { name: string }) => s.name === 'Motorcycle');

  test('keep simulated plans out of what is real: listings, charges, payments, and refunds', async () => {
    const created = await request('POST', '/scenarios', { name: 'Motorcycle' });
    assert.equal(created.status, 201);
    assert.equal((await request('POST', '/scenarios', { name: 'Motorcycle' })).body.scenarioId, created.body.scenarioId);
    const plan = await request('POST', '/schedules', {
      type: 'INSTALLMENT', idempotencyKey: 'e2e:sim-motorcycle', accountId: CARD_ACCOUNT, concept: 'Motorcycle', status: 'ACTIVE',
      startsOn: '2027-09-10', installment: { totalAtoms: mxn(2_400), installmentCount: 3 }, scenarioId: created.body.scenarioId,
    });
    assert.equal(plan.status, 201);

    assert.ok(!(await request('GET', '/schedules')).body.some((s: { concept: string }) => s.concept === 'Motorcycle'));
    assert.ok(!(await request('GET', '/occurrences')).body.some((o: { concept: string }) => o.concept === 'Motorcycle'));
    const charged = await request('POST', '/schedules/charge-due', { until: '2027-12-31' });
    assert.ok(!charged.body.charged.some((c: { concept: string }) => c.concept === 'Motorcycle'));
    assert.equal((await request('POST', `/schedules/${plan.body.scheduleId}/cancel-purchase`, { mode: 'KEEP_INSTALLMENTS', date: '2027-09-20' })).status, 422);
    const scenario = responses.scenario.parse(await motorcycle());
    assert.deepEqual(scenario.plans.map((p) => [p.concept, p.amount_atoms, p.installment_count]), [['Motorcycle', mxn(2_400), 3]]);

    const first = (await projectionWith()).items.find((i) => i.concept === 'Motorcycle');
    const paid = await post({
      type: 'PURCHASE', effectiveDate: '2027-09-10', description: 'Motorcycle (1/3)', idempotencyKey: 'e2e:sim-paid',
      fulfillsOccurrenceId: first?.occurrence_id,
      entries: [{ ledgerAccountId: ACCOUNT.expense, amountAtoms: mxn(800) }, { ledgerAccountId: ACCOUNT.card, amountAtoms: mxn(-800) }],
    });
    assert.equal(paid.status, 409);
  });

  test('add the active scenarios to the projection, marked, and leave them out on request', async () => {
    const withIt = await projectionWith();
    const simulated = withIt.items.filter((i) => i.scenario === 'Motorcycle');
    assert.deepEqual(simulated.map((i) => i.atoms), [mxn(800), mxn(800), mxn(800)]);
    assert.equal(withIt.cycles.reduce((sum, c) => sum + BigInt(c.simulated_atoms), 0n), BigInt(mxn(2_400)));

    const without = await projectionWith('none');
    assert.ok(!without.items.some((i) => i.scenario !== null));
    const total = (p: typeof withIt) => p.budgets.reduce((sum, b) => sum + BigInt(b.total_atoms), 0n);
    assert.equal(total(withIt) - total(without), BigInt(mxn(2_400))); // in the months' totals, not in discretionary spending
    assert.deepEqual(withIt.budgets.map((b) => b.remaining_atoms), without.budgets.map((b) => b.remaining_atoms));

    const id = (await motorcycle()).id;
    assert.equal((await request('POST', `/scenarios/${id}/archive`, {})).body.status, 'ARCHIVED');
    assert.ok(!(await projectionWith()).items.some((i) => i.scenario !== null));
    assert.ok((await projectionWith(id)).items.some((i) => i.scenario === 'Motorcycle'));
    assert.equal((await request('POST', `/scenarios/${id}/activate`, {})).body.status, 'ACTIVE');
  });

  test('make a scenario real when it happens: its plans are charged from then on', async () => {
    const id = (await motorcycle()).id;
    const accepted = await request('POST', `/scenarios/${id}/accept`, {});
    assert.deepEqual([accepted.body.status, accepted.body.plans], ['ARCHIVED', 1]);
    assert.ok((await request('GET', '/schedules')).body.some((s: { concept: string }) => s.concept === 'Motorcycle'));
    const charged = await request('POST', '/schedules/charge-due', { until: '2027-09-30' });
    assert.ok(charged.body.charged.some((c: { concept: string }) => c.concept === 'Motorcycle'));
    assert.deepEqual((await motorcycle()).plans, []);
  });
});

describe('people: shared purchases, obligations, and settlements', () => {
  const SAM_PARTY = '00000000-0000-7000-8000-000000000102';
  const transactionOf = async (key: string) => {
    const summary = (await request('GET', '/transactions?limit=500&includeReversed=true')).body.find((t: { idempotency_key: string }) => t.idempotency_key === key);
    return (await request('GET', `/transactions/${summary.id}`)).body;
  };

  test('split each installment of a shared MSI purchase', async () => {
    const plan = await request('POST', '/schedules', {
      type: 'INSTALLMENT', idempotencyKey: 'e2e:shared-drill', accountId: CARD_ACCOUNT, concept: 'Drill', status: 'ACTIVE', startsOn: '2028-01-10',
      installment: { totalAtoms: mxn(600), installmentCount: 3, sharedWithPartyId: SAM_PARTY, shareNumerator: 1, shareDenominator: 2 },
    });
    assert.equal(plan.status, 201);
    await request('POST', '/schedules/charge-due', { until: '2028-01-12' });
    const first = await transactionOf(`schedule:${plan.body.scheduleId}#1`);
    assert.deepEqual(first.entries.map((e: { ledger_account_id: string; amount_atoms: string }) => [e.ledger_account_id, e.amount_atoms]),
      [[ACCOUNT.expense, mxn(100)], [ACCOUNT.samReceivable, mxn(100)], [ACCOUNT.card, mxn(-200)]]);
  });

  test('record what is owed to someone when it is due, without moving cash', async () => {
    const created = await request('POST', '/schedules', {
      type: 'RECURRING', idempotencyKey: 'e2e:allowance', accountId: DEBIT_ACCOUNT, concept: 'Allowance', status: 'ACTIVE', startsOn: '2028-01-01',
      recurring: { direction: 'OUTFLOW', expectedAtoms: mxn(1_000), cadence: 'MONTHLY', expectedDay: 15, payeePartyId: SAM_PARTY },
    });
    assert.equal(created.status, 201);
    await request('POST', '/schedules/sync', { until: '2028-01-31' });
    const pending = (await request('GET', '/reports/pending?asOf=2028-01-20')).body;
    assert.ok(pending.to_charge.some((o: { concept: string }) => o.concept === 'Allowance'));
    assert.ok(!pending.to_pay_by_hand.some((o: { concept: string }) => o.concept === 'Allowance'));

    await request('POST', '/schedules/charge-due', { until: '2028-01-20' });
    const owed = await transactionOf(`schedule:${created.body.scheduleId}#1`);
    assert.deepEqual([owed.transaction_type, owed.effective_date], ['OBLIGATION_RECOGNITION', '2028-01-15']);
    assert.deepEqual(owed.entries.map((e: { ledger_account_id: string; amount_atoms: string }) => [e.ledger_account_id, e.amount_atoms]),
      [[ACCOUNT.expense, mxn(1_000)], [ACCOUNT.samReceivable, mxn(-1_000)]]);

    const income = await request('POST', '/schedules', {
      type: 'RECURRING', idempotencyKey: 'e2e:bad-payee', accountId: DEBIT_ACCOUNT, concept: 'Bad', status: 'ACTIVE', startsOn: '2028-01-01',
      recurring: { direction: 'INFLOW', expectedAtoms: mxn(1), cadence: 'MONTHLY', payeePartyId: SAM_PARTY },
    });
    assert.equal(income.status, 400);
  });

  test('project what is owed both ways, and settle each fortnight what you owe', async () => {
    const projection = responses.projection.parse((await request('GET', '/reports/projection?asOf=2028-01-20&until=2028-03-31')).body);
    const allowance = projection.items.find((i) => i.concept === 'Allowance' && i.date === '2028-02-15');
    assert.deepEqual([allowance?.party, allowance?.party_atoms, allowance?.closes_on], ['Sam', mxn(-1_000), null]);
    const drill = projection.items.find((i) => i.concept === 'Drill');
    assert.deepEqual([drill?.party, drill?.party_atoms], ['Sam', mxn(100)]);

    // Sam's balance carries from one fortnight to the next; what you owe is paid in the fortnight.
    const sam = projection.fortnights.map((f) => f.parties.find((p) => p.party === 'Sam'));
    sam.forEach((p, i) => {
      if (!p) return;
      const balance = BigInt(p.opening_atoms) + BigInt(p.they_owe_atoms) - BigInt(p.you_owe_atoms);
      assert.equal(BigInt(p.settle_atoms), balance < 0n ? -balance : 0n);
      assert.equal(BigInt(p.closing_atoms), balance + BigInt(p.settle_atoms));
      const next = sam[i + 1];
      if (next) assert.equal(next.opening_atoms, p.closing_atoms);
    });
    assert.ok(sam.some((p) => p && BigInt(p.you_owe_atoms) >= BigInt(mxn(1_000))));
    projection.fortnights.forEach((f) => assert.equal(BigInt(f.settlements_atoms), f.parties.reduce((sum, p) => sum + BigInt(p.settle_atoms), 0n)));
  });
  test('show what was recorded with someone in a period, and settle it', async () => {
    assert.equal((await post({
      type: 'SETTLEMENT', effectiveDate: '2028-01-16', description: 'You pay Sam', idempotencyKey: 'e2e:settle-sam',
      entries: [{ ledgerAccountId: ACCOUNT.samReceivable, amountAtoms: mxn(1_000) }, { ledgerAccountId: ACCOUNT.available, amountAtoms: mxn(-1_000) }],
    })).status, 201);
    const { status, body } = await request('GET', `/parties/${SAM_PARTY}/statement?from=2028-01-01&to=2028-01-31`);
    assert.equal(status, 200);
    const january = responses.partyStatement.parse(body);
    assert.deepEqual(january.lines.map((l) => [l.date, l.side, l.atoms]), [
      ['2028-01-10', 'THEY_OWE', mxn(100)], ['2028-01-15', 'YOU_OWE', mxn(-1_000)], ['2028-01-16', 'SETTLED', mxn(1_000)],
    ]);
    assert.deepEqual([january.they_owe_atoms, january.you_owe_atoms, january.settled_atoms], [mxn(100), mxn(1_000), mxn(1_000)]);
    assert.equal(BigInt(january.closing_atoms), BigInt(january.opening_atoms) + BigInt(mxn(100)));

    const fortnights = responses.fortnight.array().parse((await request('GET', '/fortnights?from=2028-01-01&to=2028-02-29')).body);
    assert.deepEqual(fortnights.map((f) => f.starts_on).slice(1), ['2028-01-15', '2028-01-31', '2028-02-15', '2028-02-29']);
    assert.ok(fortnights.every((f) => f.projected));
  });
});
