/**
 * Splits a workbook formula such as `1500.25-20-deferred!$H$2` into its
 * top-level additive terms, each evaluated exactly to atoms (1 MXN = 10,000).
 *
 * Supported: decimal numbers, cell references (optionally sheet-qualified and
 * with `$`), + - * /, unary minus, parentheses, and SUM over references, ranges
 * and expressions. A SUM that is a whole top-level term is expanded into one
 * term per argument cell, so `sum(deferred!$H$73:$H$76)` yields four terms that
 * can each be linked to their row. Anything else, such as another function,
 * throws FormulaError and the caller falls back to the cell's computed value.
 */

export class FormulaError extends Error {}

/** An exact fraction n/d with d > 0. */
interface Rational { n: bigint; d: bigint }

const ATOMS_PER_UNIT = 10_000n;

const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? (a < 0n ? -a : a) : gcd(b, a % b));

/** n/d in lowest terms, so long sums do not grow their denominators. */
function rational(n: bigint, d: bigint = 1n): Rational {
  if (d === 0n) throw new FormulaError('Division by zero');
  const divisor = gcd(n, d);
  const sign = d < 0n ? -1n : 1n;
  return { n: sign * n / divisor, d: sign * d / divisor };
}

const add = (a: Rational, b: Rational) => rational(a.n * b.d + b.n * a.d, a.d * b.d);
const mul = (a: Rational, b: Rational) => rational(a.n * b.n, a.d * b.d);
const div = (a: Rational, b: Rational) => rational(a.n * b.d, a.d * b.n);
const neg = (a: Rational) => rational(-a.n, a.d);

/** "19.25" → 1925/100, exactly. */
function fromDecimal(text: string): Rational {
  const [whole = '0', fraction = ''] = text.split('.');
  return rational(BigInt(whole + fraction || '0'), 10n ** BigInt(fraction.length));
}

/** Rounds a rational number of MXN to atoms, half to even. */
export function toAtoms(value: Rational): bigint {
  const scaled = value.n * ATOMS_PER_UNIT;
  const quotient = scaled / value.d;
  const remainder = scaled % value.d;
  const twice = 2n * (remainder < 0n ? -remainder : remainder);
  if (twice < value.d) return quotient;
  const away = quotient + (scaled < 0n ? -1n : 1n);
  if (twice > value.d) return away;
  return quotient % 2n === 0n ? quotient : away;
}

/** A cell's computed value (a JS number from the workbook) as an atoms rational. */
export function fromWorkbookNumber(value: number): Rational {
  return rational(BigInt(Math.round(value * Number(ATOMS_PER_UNIT))), ATOMS_PER_UNIT);
}

export function numberToAtoms(value: number): bigint {
  return toAtoms(fromWorkbookNumber(value));
}

// --- Tokenizer -----------------------------------------------------------------

type Token =
  | { kind: 'number'; text: string; start: number; end: number }
  | { kind: 'ref'; ref: string; start: number; end: number }
  | { kind: 'range'; refs: string[]; start: number; end: number }
  | { kind: 'sum'; start: number; end: number }
  | { kind: 'op'; op: '+' | '-' | '*' | '/' | '(' | ')' | ','; start: number; end: number };

const SHEET = String.raw`(?:'[^']+'|[A-Za-z_][\w.]*)!`;
const CELL = String.raw`\$?[A-Za-z]{1,3}\$?\d+`;
const TOKEN = new RegExp(
  String.raw`\s*(?:(\d*\.?\d+)` + // 1: number
    `|(${SHEET})?(${CELL}):(${CELL})(?![\\w(:])` + // 2-4: range, e.g. deferred!$H$73:$H$76
    `|(${SHEET})?(${CELL})(?![\\w(:])` + // 5-6: reference
    String.raw`|(SUM)\s*\(` + // 7: SUM(
    String.raw`|([-+*/(),]))`, // 8: operator
  'iy',
);

/** Largest range SUM may expand: a guard against typos like A1:Z9999. */
const MAX_RANGE_CELLS = 1_000;

const columnNumber = (letters: string) => [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
const columnLetters = (n: number): string => (n > 26 ? columnLetters(Math.floor((n - 1) / 26)) : '') + String.fromCharCode(65 + ((n - 1) % 26));

const sheetOf = (prefix: string | undefined, currentSheet: string) =>
  prefix ? prefix.slice(0, -1).replace(/^'|'$/g, '') : currentSheet;

/** "$H$73" → ["H", 73]. */
function splitCell(cell: string): [string, number] {
  const [, letters, row] = /^\$?([A-Z]+)\$?(\d+)$/.exec(cell.toUpperCase())!;
  return [letters!, Number(row)];
}

/** Every cell of a rectangular range, row by row: deferred!H73:H76 → [deferred!H73, …, deferred!H76]. */
function expandRange(sheet: string, from: string, to: string): string[] {
  const [fromCol, fromRow] = splitCell(from);
  const [toCol, toRow] = splitCell(to);
  const [col1, col2] = [columnNumber(fromCol), columnNumber(toCol)].sort((a, b) => a - b) as [number, number];
  const [row1, row2] = [fromRow, toRow].sort((a, b) => a - b) as [number, number];
  if ((col2 - col1 + 1) * (row2 - row1 + 1) > MAX_RANGE_CELLS) throw new FormulaError(`Range ${from}:${to} is too large`);
  const refs: string[] = [];
  for (let row = row1; row <= row2; row++) {
    for (let col = col1; col <= col2; col++) refs.push(`${sheet}!${columnLetters(col)}${row}`);
  }
  return refs;
}

function tokenize(formula: string, currentSheet: string): Token[] {
  const tokens: Token[] = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < formula.length) {
    const start = TOKEN.lastIndex;
    const match = TOKEN.exec(formula);
    if (!match) {
      if (/^\s*$/.test(formula.slice(start))) break;
      throw new FormulaError(`Unsupported syntax at "${formula.slice(start, start + 15)}"`);
    }
    const tokenStart = start + match[0].length - match[0].trimStart().length;
    const end = TOKEN.lastIndex;
    if (match[1] !== undefined) tokens.push({ kind: 'number', text: match[1], start: tokenStart, end });
    else if (match[3] !== undefined) {
      tokens.push({ kind: 'range', refs: expandRange(sheetOf(match[2], currentSheet), match[3], match[4]!), start: tokenStart, end });
    } else if (match[6] !== undefined) {
      const ref = `${sheetOf(match[5], currentSheet)}!${match[6].replaceAll('$', '').toUpperCase()}`;
      tokens.push({ kind: 'ref', ref, start: tokenStart, end });
    } else if (match[7] !== undefined) tokens.push({ kind: 'sum', start: tokenStart, end });
    else tokens.push({ kind: 'op', op: match[8] as '+', start: tokenStart, end });
  }
  return tokens;
}

// --- Parser and evaluator ---------------------------------------------------------

export type Resolve = (ref: string) => number;

export interface Term {
  /** Source text of the term, without its leading sign. */
  text: string;
  /** Signed value of the term in atoms. */
  atoms: bigint;
  /** Cell references used by the term, e.g. ["deferred!H2"]. */
  refs: string[];
}

/** One argument cell or expression of a SUM, before its sign is applied. */
interface Part { text: string; value: Rational; refs: string[] }

class Parser {
  private readonly tokens: Token[];
  private readonly resolve: Resolve;
  private readonly formula: string;
  private index = 0;
  private refs: string[] = [];

  constructor(tokens: Token[], resolve: Resolve, formula: string) {
    this.tokens = tokens;
    this.resolve = resolve;
    this.formula = formula;
  }

  /** Top level: a sum of terms, kept apart. */
  terms(): Term[] {
    const formula = this.formula;
    const terms: Term[] = [];
    let sign = 1n;
    for (;;) {
      if (this.peekOp('+') || this.peekOp('-')) {
        sign = this.next().kind === 'op' && (this.tokens[this.index - 1] as { op: string }).op === '-' ? -sign : sign;
        continue;
      }
      const parts = this.wholeSum();
      if (parts) {
        for (const part of parts) {
          terms.push({ text: part.text, atoms: toAtoms(sign === 1n ? part.value : neg(part.value)), refs: part.refs });
        }
      } else {
        const start = this.tokens[this.index]?.start ?? formula.length;
        this.refs = [];
        const value = this.product();
        const end = this.tokens[this.index - 1]!.end;
        terms.push({ text: formula.slice(start, end), atoms: toAtoms(sign === 1n ? value : neg(value)), refs: this.refs });
      }
      if (this.index >= this.tokens.length) return terms;
      if (!this.peekOp('+') && !this.peekOp('-')) throw new FormulaError('Expected + or -');
      sign = 1n;
    }
  }

  /**
   * A SUM that is a whole top-level term (`…-sum(F13:J13)+…`) as its argument
   * parts; undefined when there is none here or it is part of a product
   * (`sum(A1:A2)*2`), which is then evaluated as one term.
   */
  private wholeSum(): Part[] | undefined {
    if (this.tokens[this.index]?.kind !== 'sum') return undefined;
    const start = this.index++;
    const parts = this.sumArguments();
    if (this.index >= this.tokens.length || this.peekOp('+') || this.peekOp('-')) return parts;
    this.index = start;
    return undefined;
  }

  /** The arguments of SUM( … ), after the opening token, through the closing parenthesis. */
  private sumArguments(): Part[] {
    const parts: Part[] = [];
    const outerRefs = this.refs;
    for (;;) {
      const token = this.tokens[this.index];
      if (token?.kind === 'range') {
        this.index++;
        for (const ref of token.refs) parts.push({ text: ref, value: fromWorkbookNumber(this.resolve(ref)), refs: [ref] });
      } else {
        this.refs = [];
        const start = token?.start ?? this.formula.length;
        const value = this.expression();
        parts.push({ text: this.formula.slice(start, this.tokens[this.index - 1]!.end), value, refs: this.refs });
      }
      const op = this.op();
      if (op === ')') break;
      if (op !== ',') throw new FormulaError('Expected , or )');
    }
    this.refs = outerRefs;
    return parts;
  }

  private expression(): Rational {
    let value = this.product();
    while (this.peekOp('+') || this.peekOp('-')) {
      const op = this.op();
      const right = this.product();
      value = op === '+' ? add(value, right) : add(value, neg(right));
    }
    return value;
  }

  private product(): Rational {
    let value = this.factor();
    while (this.peekOp('*') || this.peekOp('/')) {
      const op = this.op();
      const right = this.factor();
      value = op === '*' ? mul(value, right) : div(value, right);
    }
    return value;
  }

  private factor(): Rational {
    const token = this.next();
    if (token.kind === 'number') return fromDecimal(token.text);
    if (token.kind === 'ref') {
      this.refs.push(token.ref);
      return fromWorkbookNumber(this.resolve(token.ref));
    }
    if (token.kind === 'sum') {
      const parts = this.sumArguments();
      this.refs.push(...parts.flatMap((part) => part.refs));
      return parts.reduce((total, part) => add(total, part.value), rational(0n));
    }
    if (token.kind === 'range') throw new FormulaError('A range is only supported inside SUM');
    if (token.op === '-') return neg(this.factor());
    if (token.op === '+') return this.factor();
    if (token.op === '(') {
      const value = this.expression();
      if (this.op() !== ')') throw new FormulaError('Expected )');
      return value;
    }
    throw new FormulaError(`Unexpected ${token.op}`);
  }

  private next(): Token {
    const token = this.tokens[this.index++];
    if (!token) throw new FormulaError('Unexpected end of formula');
    return token;
  }

  private op(): string {
    const token = this.next();
    if (token.kind !== 'op') throw new FormulaError('Expected an operator');
    return token.op;
  }

  private peekOp(op: string): boolean {
    const token = this.tokens[this.index];
    return token?.kind === 'op' && token.op === op;
  }
}

/**
 * Splits `formula` (without the leading "=") into signed additive terms.
 * `currentSheet` qualifies unqualified references; `resolve` returns the
 * computed value of a referenced cell.
 */
export function splitTerms(formula: string, currentSheet: string, resolve: Resolve): Term[] {
  const tokens = tokenize(formula, currentSheet);
  if (tokens.length === 0) throw new FormulaError('Empty formula');
  return new Parser(tokens, resolve, formula).terms();
}
