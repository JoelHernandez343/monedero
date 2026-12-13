// Display helpers. Amounts are integer atoms (1 MXN = 10,000); they are only
// converted to pesos for display or for the exported workbook.

const ATOMS = 10_000n;

/** "$1,234.50" (rounded to cents, half to even); negative amounts as "-$1,234.50". */
export function formatAtoms(atoms: bigint | string): string {
  const value = typeof atoms === 'string' ? BigInt(atoms) : atoms;
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  let cents = absolute / 100n;
  const rest = absolute % 100n;
  if (rest > 50n || (rest === 50n && cents % 2n === 1n)) cents += 1n;
  const pesos = (cents / 100n).toLocaleString('en-US');
  const centsText = (cents % 100n).toString().padStart(2, '0');
  // An amount that rounds to zero cents has no sign: "$0.00", not "-$0.00".
  return `${negative && cents > 0n ? '-' : ''}$${pesos}.${centsText}`;
}

/** Pesos as a JS number, for workbook cells. */
export const atomsToNumber = (atoms: bigint | string) => Number(typeof atoms === 'string' ? BigInt(atoms) : atoms) / Number(ATOMS);

/**
 * Parses what a person types: "1,200.50", "$350", or a sum such as "1200+350-50".
 * Returns atoms, or undefined when the text is not a valid amount.
 */
export function parseAmountToAtoms(text: string): bigint | undefined {
  const cleaned = text.replace(/[$,\s]/g, '');
  if (!/^[-+]?\d+(\.\d{1,4})?([-+]\d+(\.\d{1,4})?)*$/.test(cleaned)) return undefined;
  const terms = cleaned.match(/[-+]?\d+(\.\d+)?/g) ?? [];
  return terms.reduce((sum, term) => {
    const sign = term.startsWith('-') ? -1n : 1n;
    const [whole, fraction = ''] = term.replace(/^[-+]/, '').split('.') as [string, string?];
    return sum + sign * (BigInt(whole) * ATOMS + BigInt(fraction.padEnd(4, '0')));
  }, 0n);
}
