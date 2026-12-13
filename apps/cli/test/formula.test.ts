import { describe, expect, test } from 'bun:test';
import { FormulaError, numberToAtoms, splitTerms, toAtoms } from '../src/workbook/formula.ts';

const noRefs = () => {
  throw new Error('unexpected reference');
};
const atomsOf = (formula: string, resolve: (ref: string) => number = noRefs) =>
  splitTerms(formula, 'debt', resolve).map((term) => term.atoms);

describe('splitTerms', () => {
  test('keeps each amount of a sum as its own signed term', () => {
    // Total spending minus two fixed charges moved to column G.
    expect(atomsOf('1234.56-100-50')).toEqual([12_345_600n, -1_000_000n, -500_000n]);
  });

  test('resolves sheet-qualified references with $ and keeps the reference', () => {
    const terms = splitTerms('1500.25-20-deferred!$H$2', 'debt', (ref) => {
      expect(ref).toBe('deferred!H2');
      return 666.6666666666666;
    });
    expect(terms.map((t) => t.atoms)).toEqual([15_002_500n, -200_000n, -6_666_667n]);
    expect(terms[2]!.refs).toEqual(['deferred!H2']);
    expect(terms[2]!.text).toBe('deferred!$H$2');
  });

  test('evaluates products and quotients exactly inside a term', () => {
    // Half of a shared 99 charge.
    expect(atomsOf('-300-95+99/2-10')).toEqual([-3_000_000n, -950_000n, 495_000n, -100_000n]);
    expect(atomsOf('100*3')).toEqual([3_000_000n]);
  });

  test('qualifies same-sheet references with the current sheet', () => {
    const terms = splitTerms('C4+G4+1000', 'balance', (ref) => ({ 'balance!C4': 500, 'balance!G4': 25.5 })[ref]!);
    expect(terms.map((t) => t.refs)).toEqual([['balance!C4'], ['balance!G4'], []]);
  });

  test('keeps a parenthesized group as one term', () => {
    expect(atomsOf('(100+50)/2-10')).toEqual([750_000n, -100_000n]);
  });

  test('handles a leading unary minus', () => {
    expect(atomsOf('-2276')).toEqual([-22_760_000n]);
  });

  test('expands a whole SUM term into one term per cell, keeping its sign', () => {
    // MSI installments of two plan ranges, each linkable to its row.
    const values: Record<string, number> = { 'deferred!H73': 100, 'deferred!H74': 200, 'deferred!H75': 0, 'deferred!H76': 50.5 };
    const terms = splitTerms('sum(deferred!$H$73:$H$75)+SUM(deferred!$H$76)', 'debt', (ref) => values[ref]!);
    expect(terms.map((t) => [t.text, t.atoms, t.refs])).toEqual([
      ['deferred!H73', 1_000_000n, ['deferred!H73']],
      ['deferred!H74', 2_000_000n, ['deferred!H74']],
      ['deferred!H75', 0n, ['deferred!H75']],
      ['deferred!$H$76', 505_000n, ['deferred!H76']],
    ]);
    // Total spending minus the columns it was split into.
    expect(atomsOf('1000-sum(F13:G13)', (ref) => ({ 'debt!F13': 100, 'debt!G13': 200 })[ref]!))
      .toEqual([10_000_000n, -1_000_000n, -2_000_000n]);
  });

  test('expands rectangular ranges row by row', () => {
    const seen: string[] = [];
    splitTerms('SUM(A1:B2)', 'debt', (ref) => (seen.push(ref), 1));
    expect(seen).toEqual(['debt!A1', 'debt!B1', 'debt!A2', 'debt!B2']);
  });

  test('evaluates a SUM inside a product as one term', () => {
    const terms = splitTerms('SUM(A1:A2)*2-1', 'debt', (ref) => ({ 'debt!A1': 1, 'debt!A2': 2 })[ref]!);
    expect(terms.map((t) => [t.atoms, t.refs])).toEqual([[60_000n, ['debt!A1', 'debt!A2']], [-10_000n, []]]);
  });

  test('rejects other functions and ranges outside SUM', () => {
    expect(() => atomsOf('IF(C2>0,1,2)')).toThrow(FormulaError);
    expect(() => atomsOf('C2:J2')).toThrow(FormulaError);
    expect(() => atomsOf('SUM(A1:Z9999)')).toThrow(FormulaError);
  });
});

describe('long formulas', () => {
  test('keep exact results without growing fractions', () => {
    // A hundred 1/3 terms inside one group: reduced fractions add up to 100/3 exactly.
    expect(atomsOf(`(${Array.from({ length: 100 }, () => '1/3').join('+')})*3`)).toEqual([1_000_000n]);
  });
});

describe('rounding to atoms', () => {
  test('rounds half to even', () => {
    expect(toAtoms({ n: 1n, d: 20_000n })).toBe(0n); // 0.00005 → 0
    expect(toAtoms({ n: 3n, d: 20_000n })).toBe(2n); // 0.00015 → 0.0002
    expect(toAtoms({ n: -3n, d: 20_000n })).toBe(-2n);
  });

  test('converts workbook floats without binary noise', () => {
    expect(numberToAtoms(0.1 + 0.2)).toBe(3_000n); // 0.30000000000000004
  });
});
