import { describe, expect, test } from 'bun:test';
import { formatAtoms } from '../src/money.ts';

describe('formatAtoms', () => {
  test('rounds to cents and signs only what is not zero', () => {
    expect(formatAtoms(-12_345_600n)).toBe('-$1,234.56');
    expect(formatAtoms(-50n)).toBe('$0.00');
    expect(formatAtoms('-51')).toBe('-$0.01');
  });
});
