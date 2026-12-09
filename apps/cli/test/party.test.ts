import { describe, expect, test } from 'bun:test';
import { type PartyFortnight, partyLines } from '../src/commands/party.tsx';

const fortnight: PartyFortnight = {
  party: 'Papás',
  fortnight: { starts_on: '2026-11-30', ends_on: '2026-12-14', projected: false },
  opening: 0n,
  theyOwe: [
    { date: '2026-12-01', description: 'Netflix (half)', atoms: '2335000', projected: false },
    { date: '2026-12-04', description: 'Regadera (10/12)', atoms: '1008300', projected: false },
  ],
  youOwe: [
    { date: '2026-11-30', description: 'Quincena', atoms: '60000000', projected: false },
    { date: '2026-11-30', description: 'Coche', atoms: '35000000', projected: false },
    { date: '2026-12-10', description: 'YouTube Premium', atoms: '1395000', projected: true },
  ],
  settled: 85731700n,
  toSettle: 1395000n,
  closing: 0n,
};

describe('partyLines', () => {
  test('lays out both sides like the sheet, then what was paid and what is left', () => {
    const lines = partyLines(fortnight);
    expect(lines[0]).toBe('PAPÁS · fortnight 2026-11-30 → 2026-12-14');
    expect(lines[3]).toContain('Netflix (half)');
    expect(lines[3]).toContain('Quincena');
    expect(lines[5]).toContain('YouTube Premium *');
    expect(lines.find((l) => l.includes('Total'))).toContain('$334.33');
    expect(lines).toContain('  Before it: You and Papás are even');
    expect(lines.find((l) => l.startsWith('  You paid them'))).toContain('$8,573.17');
    expect(lines.find((l) => l.startsWith('  To pay them in it'))).toContain('$139.50');
    expect(lines.at(-1)).toBe('  * still to come');
  });
});
