// Dates as the forms keep them: "2026-12-05" for a day, "2026-12" for a month.
const pad = (number) => String(number).padStart(2, '0');
const patterns = { date: /^\d{4}-\d{2}-\d{2}$/, month: /^\d{4}-\d{2}$/ };

export const isDateType = (type) => type === 'date' || type === 'month';

/** A value of the type that is a real day or month. */
export function isValidValue(type, value) {
  if (!patterns[type].test(value)) return false;
  const [year, month, day = 1] = value.split('-').map(Number);
  return year >= 1900 && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** What was typed, in any of the usual ways (2026-12-5, 2026/12/05, 2026年12月5日, 20261205); null when it is no date. */
export function parseTyped(type, text) {
  const typed = String(text).trim();
  const whole = type === 'date' ? /^(\d{4})(\d{2})(\d{2})$/ : /^(\d{4})(\d{2})$/;
  const parts = type === 'date' ? /^(\d{4})\D+(\d{1,2})\D+(\d{1,2})\D*$/ : /^(\d{4})\D+(\d{1,2})\D*$/;
  const match = whole.exec(typed) || parts.exec(typed);
  if (!match) return null;
  const value = [match[1], ...match.slice(2).map(pad)].join('-');
  return isValidValue(type, value) ? value : null;
}

/** As shown in the field. Anything that is no date is shown as it is, not hidden. */
export function displayDate(type, value) {
  if (type !== 'month' || !isValidValue('month', value)) return value || '';
  const [year, month] = value.split('-');
  return `${year}年${Number(month)}月`;
}

export function shiftDay(value, days) {
  const [year, month, day] = value.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

/** Months on or back; a day keeps its number, or the month's last where there is none. */
export function shiftMonth(value, months) {
  const [year, month, day] = value.split('-').map(Number);
  const first = new Date(Date.UTC(year, month - 1 + months, 1));
  const at = `${first.getUTCFullYear()}-${pad(first.getUTCMonth() + 1)}`;
  if (!day) return at;
  return `${at}-${pad(Math.min(day, new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate()))}`;
}

/** The weeks a month is shown in, Monday first, always six so the panel keeps its height. */
export function monthDays(month) {
  const first = `${month}-01`;
  const weekday = (new Date(`${first}T00:00:00Z`).getUTCDay() + 6) % 7;
  return Array.from({ length: 42 }, (_, index) => {
    const value = shiftDay(first, index - weekday);
    return { value, day: Number(value.slice(8)), outside: value.slice(0, 7) !== month };
  });
}

export const inRange = (value, min, max) => (!min || value >= min) && (!max || value <= max);
