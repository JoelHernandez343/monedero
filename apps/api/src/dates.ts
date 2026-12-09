// ISO dates ('YYYY-MM-DD') calculated in UTC, so no timezone can shift them.

const parse = (date: string) => new Date(`${date}T00:00:00Z`);
const format = (date: Date) => date.toISOString().slice(0, 10);

export function addDays(date: string, days: number): string {
  const d = parse(date);
  d.setUTCDate(d.getUTCDate() + days);
  return format(d);
}

/** The given day of `date`'s month, or the month's last day when it is shorter (day 31 in February = the 28th). */
export function dayOfMonth(date: string, day: number): string {
  const d = parse(date);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return format(d);
}

/** Same day of the month `months` later, clamped to that month's last day. */
export function addMonths(date: string, months: number, day = parse(date).getUTCDate()): string {
  const d = parse(date);
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  return dayOfMonth(format(d), day);
}

/**
 * Today's date in a time zone, e.g. the workspace's: in Mexico City, 9 p.m. on
 * the 8th is already the 9th in UTC, but the date there is still the 8th.
 */
export function todayIn(timeZone: string, now: Date = new Date()): string {
  // en-CA formats dates as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
