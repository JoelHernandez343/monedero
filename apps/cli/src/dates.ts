// ISO dates ('YYYY-MM-DD') are calculated in UTC, so no timezone can shift them;
// only "today" comes from the local clock, because it is the person's date.

const parse = (date: string) => new Date(`${date}T00:00:00Z`);
const format = (date: Date) => date.toISOString().slice(0, 10);

/** Whether `text` is a real YYYY-MM-DD date (not 2026-02-30 or 2026-13-01). */
export function isRealDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = parse(text);
  return !Number.isNaN(date.getTime()) && format(date) === text;
}

export function addDays(date: string, days: number): string {
  const d = parse(date);
  d.setUTCDate(d.getUTCDate() + days);
  return format(d);
}

/**
 * Same day of the month (or `day`), clamped to the month's last day
 * (Jan 31 + 1 month = Feb 28).
 */
export function addMonths(date: string, months: number, day = parse(date).getUTCDate()): string {
  const d = parse(date);
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return format(d);
}

/** Today's date where the person is, not in UTC (after 18:00 in Mexico, UTC is already tomorrow). */
export function today(now: Date = new Date()): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}
