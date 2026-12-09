import { describe, expect, test } from 'bun:test';
import type { CardCycle, Occurrence, ScheduleSummary } from '../src/api.ts';
import {
  type Catalog, cardPayment, cards, cashAccounts, corrected, cycleToPay, envelopeMove, envelopes, expense, fixedCharge, msiPurchase,
  cancellationPreview, chargesToConfirm, confirmation, parseShare, people, settleUp, shareOf, purchaseCancellation, expectedIncome, openFixedCharges, receivables, refund, suggestFixedCharge,
} from '../src/movements.ts';

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

/** A fictional catalog: a card, a debit account with two envelopes, and Sam who owes you. */
const catalog: Catalog = {
  accounts: [
    { id: id(201), stable_name: 'Card A', account_type: 'CREDIT_CARD', status: 'ACTIVE', credit_limit_atoms: '100000000', closing_day: 5, payment_window_days: 20, ledger_account_id: id(305), ledger_account_code: 'liability:card:card-a', role: 'CARD_LIABILITY' },
    { id: id(202), stable_name: 'Debit', account_type: 'CASH', status: 'ACTIVE', credit_limit_atoms: null, closing_day: null, payment_window_days: null, ledger_account_id: id(302), ledger_account_code: 'asset:cash:debit:available', role: 'ENVELOPE_AVAILABLE' },
  ],
  ledgerAccounts: [
    { id: id(302), code: 'asset:cash:debit:available', display_name: 'Available', account_class: 'ASSET', role: 'ENVELOPE_AVAILABLE', normal_balance: 'DEBIT', allows_direct_posting: true, financial_account_id: id(202), party_id: null },
    { id: id(303), code: 'asset:cash:debit:savings', display_name: 'Savings', account_class: 'ASSET', role: 'ENVELOPE_RESERVED', normal_balance: 'DEBIT', allows_direct_posting: true, financial_account_id: id(202), party_id: null },
    { id: id(306), code: 'asset:receivable:sam', display_name: null, account_class: 'ASSET', role: 'RECEIVABLE', normal_balance: 'DEBIT', allows_direct_posting: true, financial_account_id: null, party_id: id(102) },
    { id: id(307), code: 'expense:general', display_name: null, account_class: 'EXPENSE', role: 'EXPENSE', normal_balance: 'DEBIT', allows_direct_posting: true, financial_account_id: null, party_id: null },
  ],
  categories: [{ id: id(401), parent_id: null, code: 'FOOD', display_name: 'Food' }],
  parties: [{ id: id(102), kind: 'PERSON', display_name: 'Sam' }],
};

const card = cards(catalog)[0]!;
const debit = cashAccounts(catalog)[0]!;
const [available, savings] = envelopes(catalog, debit.financialAccountId) as [ReturnType<typeof envelopes>[number], ReturnType<typeof envelopes>[number]];
const sam = receivables(catalog)[0]!;

describe('movements', () => {
  test('splits an expense between spending and what someone owes you', () => {
    const request = expense(catalog, { date: '2026-11-20', amountAtoms: 10_000_000n, source: card, categoryId: id(401), owed: { receivable: sam, amountAtoms: 4_000_000n } });
    expect(request.type).toBe('PURCHASE');
    expect(request.description).toBe('Food');
    expect(request.entries).toEqual([
      { ledgerAccountId: id(307), amountAtoms: '6000000', categoryId: id(401) },
      { ledgerAccountId: id(306), amountAtoms: '4000000' },
      { ledgerAccountId: id(305), amountAtoms: '-10000000' },
    ]);
  });

  test('records a purchase made entirely for someone else', () => {
    const request = expense(catalog, { date: '2026-11-21', amountAtoms: 3_000_000n, source: debit, owed: { receivable: sam, amountAtoms: 3_000_000n } });
    expect(request.type).toBe('CASH_EXPENSE');
    expect(request.description).toBe('Purchase for Sam');
    expect(request.entries.map((e) => e.ledgerAccountId)).toEqual([id(306), id(302)]);
  });

  test('needs a category for the part you spend', () => {
    expect(() => expense(catalog, { date: '2026-11-20', amountAtoms: 100n, source: card })).toThrow('needs a category');
  });

  test('names envelope moves after what they do', () => {
    expect(envelopeMove({ date: '2026-11-15', amountAtoms: 1n, from: available, to: savings }).description).toBe('Set aside in Savings');
    expect(envelopeMove({ date: '2026-11-15', amountAtoms: 1n, from: savings, to: available }).description).toBe('Take out of Savings');
    expect(() => envelopeMove({ date: '2026-11-15', amountAtoms: 1n, from: savings, to: savings })).toThrow('two different');
  });

  test('applies a card payment to its statement and keeps a given description', () => {
    const request = cardPayment({ date: '2026-12-10', description: 'December statement', amountAtoms: 5n, card, cycleId: id(501), from: debit });
    expect(request.description).toBe('December statement');
    expect(request.entries[0]).toEqual({ ledgerAccountId: id(305), amountAtoms: '5', cardCycleId: id(501) });
  });

  test('sends a refund back to the account with its category', () => {
    const request = refund(catalog, { date: '2026-11-22', amountAtoms: 500_000n, to: card, categoryId: id(401) });
    expect(request.entries).toEqual([
      { ledgerAccountId: id(305), amountAtoms: '500000' },
      { ledgerAccountId: id(307), amountAtoms: '-500000', categoryId: id(401) },
    ]);
  });

  test('rejects amounts that are not positive', () => {
    expect(() => refund(catalog, { date: '2026-11-22', amountAtoms: 0n, to: card, categoryId: id(401) })).toThrow('positive');
  });
});

describe('cycleToPay', () => {
  const cycle = (closes_on: string, pending: string): CardCycle => ({ id: closes_on, starts_on: closes_on, closes_on, due_on: closes_on, pending_atoms: pending });

  test('picks the latest closed statement with something pending', () => {
    const cycles = [cycle('2026-10-05', '100'), cycle('2026-11-05', '0'), cycle('2026-12-05', '500')];
    expect(cycleToPay(cycles, '2026-11-20')?.closes_on).toBe('2026-10-05');
    expect(cycleToPay(cycles, '2026-12-10')?.closes_on).toBe('2026-12-05');
    expect(cycleToPay(cycles, '2026-10-01')).toBeUndefined();
  });
});

describe('corrected', () => {
  const detail = (over: Partial<Parameters<typeof corrected>[0]> = {}): Parameters<typeof corrected>[0] => ({
    id: id(900), workspace_id: id(1), transaction_type: 'PURCHASE', status: 'POSTED', reality: 'ACTUAL', scenario_id: null,
    occurred_at: '2026-11-20T00:00:00Z', effective_date: '2026-11-20', description: 'Groceries', merchant_party_id: null,
    note: null, reversal_of_id: null, reversed_by_id: null, fulfills_occurrence_id: id(700), idempotency_key: 'k',
    created_at: '2026-11-20T00:00:00Z', posted_at: '2026-11-20T00:00:00Z', edited_at: null, created_by: null,
    entries: [
      { line_no: 1, ledger_account_id: id(307), ledger_account_code: 'expense:general', category_id: id(401), card_cycle_id: null, amount_atoms: '1000', memo: null, external_ref: null },
      { line_no: 2, ledger_account_id: id(305), ledger_account_code: 'liability:card:card-a', category_id: null, card_cycle_id: id(501), amount_atoms: '-1000', memo: null, external_ref: 'REF-1' },
    ],
    ...over,
  });

  test('changes the amount of a two-line movement and pays the same installment again', () => {
    const request = corrected(detail(), { amountAtoms: 1500n });
    expect(request.idempotencyKey).toBe(`correction:${id(900)}`);
    expect(request.fulfillsOccurrenceId).toBe(id(700));
    expect(request.entries.map((e) => [e.amountAtoms, e.cardCycleId])).toEqual([['1500', undefined], ['-1500', id(501)]]);
    expect(request.entries.some((e) => 'externalRef' in e)).toBe(false);
  });

  test('lets the API pick the cycle of a new date for a charge', () => {
    const request = corrected(detail(), { date: '2026-12-20' });
    expect(request.effectiveDate).toBe('2026-12-20');
    expect(request.entries[1]!.cardCycleId).toBeUndefined();
  });

  test('refuses a new amount for richer movements and corrections of reversals', () => {
    const three = detail({ entries: [...detail().entries, { ...detail().entries[0]!, line_no: 3 }] });
    expect(() => corrected(three, { amountAtoms: 5n })).toThrow('has 3 lines');
    expect(() => corrected(detail({ reversal_of_id: id(1) }), { date: '2026-12-01' })).toThrow('reversal');
  });
});

describe('fixed charges', () => {
  const occurrence = (concept: string, due_on: string, expected: string, over: Partial<Occurrence> = {}): Occurrence => ({
    id: concept, schedule_id: id(800), sequence_no: 1, due_on, expected_atoms: expected, state: 'SCHEDULED', fulfilled_transaction_id: null,
    schedule_type: 'RECURRING', concept, account: 'Card A', account_id: id(201), direction: 'OUTFLOW', auto_pay: false, installment_count: null, ...over,
  });
  test('lists the automatic fixed charges to confirm, oldest first', () => {
    const music = (due_on: string) => occurrence('Music', due_on, '2000000', { auto_pay: true });
    const listed = chargesToConfirm([music('2027-04-15'), occurrence('Power bill', '2027-03-05', '5000000'), music('2027-03-15')]);
    expect(listed.map((o) => o.due_on)).toEqual(['2027-03-15', '2027-04-15']);
  });

  test('expects income every month on a day, the last day with 31', () => {
    const salary = expectedIncome({ to: { financialAccountId: id(202) }, concept: 'Salary', amountAtoms: 280_000_000n, day: 31, startsOn: '2027-01-01' });
    expect([salary.accountId, salary.recurring]).toEqual([id(202), { direction: 'INFLOW', cadence: 'MONTHLY', expectedAtoms: '280000000', expectedDay: 31 }]);
    expect(() => expectedIncome({ to: { financialAccountId: id(202) }, concept: 'Salary', amountAtoms: 1n, day: 32, startsOn: '2027-01-01' })).toThrow('between 1 and 31');
  });

  test('confirms with only what differs from what was expected', () => {
    const music = occurrence('Music', '2027-03-15', '2000000', { auto_pay: true });
    expect(confirmation(music, { date: '2027-03-15', financialAccountId: id(201), amountAtoms: 2_000_000n })).toEqual({});
    expect(confirmation(music, { date: '2027-03-18', financialAccountId: id(202), amountAtoms: 2_200_000n }))
      .toEqual({ date: '2027-03-18', accountId: id(202), amountAtoms: '2200000' });
    expect(() => confirmation(music, { amountAtoms: 0n })).toThrow();
  });

  const open = [
    occurrence('Power bill', '2027-03-05', '5000000'),
    occurrence('Phone plan', '2027-03-08', '3000000'),
    occurrence('Water', '2027-05-05', '2000000'),
    occurrence('TV', '2027-03-06', '1000000', { schedule_type: 'INSTALLMENT' }),
  ];

  test('suggests the charge that shares a word with the description', () => {
    expect(suggestFixedCharge(open, { date: '2027-03-06', amountAtoms: 4_800_000n, description: 'power march' })?.concept).toBe('Power bill');
  });

  test('suggests by a close amount when the description says nothing', () => {
    expect(suggestFixedCharge(open, { date: '2027-03-07', amountAtoms: 3_050_000n })?.concept).toBe('Phone plan');
  });

  test('suggests nothing far from the due date or for installments', () => {
    expect(suggestFixedCharge(open, { date: '2027-04-20', amountAtoms: 2_000_000n, description: 'water' })).toBeUndefined();
    expect(openFixedCharges(open, '2027-03-06').map((o) => o.concept)).toEqual(['Power bill', 'Phone plan']);
  });

  test('builds MSI and fixed charge requests', () => {
    expect(msiPurchase({ card, concept: 'Phone', totalAtoms: 10n, installments: 3, date: '2027-03-10' }))
      .toMatchObject({ type: 'INSTALLMENT', accountId: id(201), startsOn: '2027-03-10', installment: { totalAtoms: '10', installmentCount: 3 } });
    expect(() => msiPurchase({ card, concept: 'Phone', totalAtoms: 10n, installments: 1, date: '2027-03-10' })).toThrow('at least 2');
    // Simulated: a single installment is a one-time purchase.
    expect(msiPurchase({ card, concept: 'Motorcycle', totalAtoms: 10n, installments: 1, date: '2027-03-10', scenarioId: id(950) }).scenarioId).toBe(id(950));
    expect(fixedCharge({ account: card, concept: 'Music', amountAtoms: 200n, day: 15, autoPay: true, sharedWith: { partyId: id(102), numerator: 1, denominator: 2 }, startsOn: '2027-03-01' }).recurring)
      .toEqual({ direction: 'OUTFLOW', cadence: 'MONTHLY', expectedAtoms: '200', autoPay: true, expectedDay: 15, sharedWithPartyId: id(102), shareNumerator: 1, shareDenominator: 2 });
  });
});

describe('cancelling an MSI purchase', () => {
  const summary: ScheduleSummary = {
    id: id(900), schedule_type: 'INSTALLMENT', concept: 'Laptop', status: 'ACTIVE', starts_on: '2027-01-10', ends_on: null, account: 'Card A',
    total_amount_atoms: '30000000', installment_count: 3, direction: null, expected_amount_atoms: null, cadence: null,
    fulfilled: 2, pending: 1, pending_atoms: '10000000', next_due_on: '2027-03-06',
  };

  test('sends only the amounts that apply to the mode', () => {
    expect(purchaseCancellation({ mode: 'UNTRACK', date: '2027-03-01', refundAtoms: 5n, settleAtoms: 5n })).toEqual({ mode: 'UNTRACK', date: '2027-03-01' });
    expect(purchaseCancellation({ mode: 'KEEP_INSTALLMENTS', date: '2027-03-01', refundAtoms: 5n, settleAtoms: 5n }))
      .toEqual({ mode: 'KEEP_INSTALLMENTS', date: '2027-03-01', refundAtoms: '5' });
    expect(() => purchaseCancellation({ mode: 'SETTLE', date: '2027-03-01', settleAtoms: 0n })).toThrow();
  });

  test('says what will be recorded', () => {
    expect(cancellationPreview(summary, { mode: 'SETTLE', date: '2027-03-01' })).toEqual([
      'Refund of $3,000.00 to Card A on 2027-03-01.',
      'A charge of $1,000.00 for the 1 installments left ($1,000.00), then the plan ends.',
    ]);
    expect(cancellationPreview(summary, { mode: 'KEEP_INSTALLMENTS', date: '2027-03-01', refundAtoms: '25000000' })[0]).toContain('$2,500.00');
    expect(cancellationPreview({ ...summary, pending: 0, pending_atoms: '0' }, { mode: 'SETTLE', date: '2027-03-01' })[0]).toContain('already charged');
  });
});

describe('people', () => {
  test('reads a share as a fraction and takes it in whole cents', () => {
    expect(parseShare('1/2')).toEqual({ numerator: 1, denominator: 2 });
    expect(() => parseShare('3/2')).toThrow('fraction');
    expect(shareOf(4_670_000n, parseShare('1/2'))).toBe(2_335_000n); // half of 467.00
    expect(shareOf(1_000_000n, parseShare('1/3'))).toBe(333_300n); // 33.33, not 33.3333
  });

  test('lists the people with an account of their own', () => {
    expect(people(catalog).map((p) => [p.label, p.partyId])).toEqual([['Sam', id(102)]]);
  });

  test('settles up by the sign of the balance', () => {
    const [sam] = people(catalog);
    const [debit] = cashAccounts(catalog);
    if (!sam || !debit) throw new Error('fixture');
    const youOwe = settleUp({ date: '2027-01-15', person: sam, cash: debit, balanceAtoms: -95_000_000n });
    expect([youOwe.type, youOwe.entries.map((e) => e.amountAtoms)]).toEqual(['SETTLEMENT', ['95000000', '-95000000']]);
    const theyOwe = settleUp({ date: '2027-01-15', person: sam, cash: debit, balanceAtoms: 2_000_000n, amountAtoms: 500_000n });
    expect([theyOwe.type, theyOwe.entries.map((e) => e.amountAtoms)]).toEqual(['REIMBURSEMENT', ['500000', '-500000']]);
    expect(() => settleUp({ date: '2027-01-15', person: sam, cash: debit, balanceAtoms: 0n })).toThrow('Nothing to settle');
  });

  test('shares an MSI purchase and owes a fixed charge to someone', () => {
    const [card] = cards(catalog);
    if (!card) throw new Error('fixture');
    expect(msiPurchase({ card, concept: 'Drill', totalAtoms: 6_000_000n, installments: 3, date: '2028-01-10', sharedWith: { partyId: id(102), numerator: 1, denominator: 2 } }).installment)
      .toEqual({ totalAtoms: '6000000', installmentCount: 3, sharedWithPartyId: id(102), shareNumerator: 1, shareDenominator: 2 });
    expect(fixedCharge({ account: { financialAccountId: id(202) }, concept: 'Allowance', amountAtoms: 60_000_000n, day: 15, autoPay: false, owedTo: id(102), startsOn: '2028-01-01' }).recurring?.payeePartyId)
      .toBe(id(102));
  });
});
