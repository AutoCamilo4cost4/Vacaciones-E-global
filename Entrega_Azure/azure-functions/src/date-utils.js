export function dateOnly(value) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = String(value || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return '';
  const date = new Date(`${text}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text ? '' : text;
}

export function addDays(date, amount) {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + amount);
  return value.toISOString().slice(0, 10);
}

export function countWorkdays(from, to, holidays) {
  const start = new Date(`${from}T00:00:00.000Z`);
  const days = Math.floor((Date.parse(`${to}T00:00:00.000Z`) - start.getTime()) / 86400000) + 1;
  const fullWeeks = Math.floor(days / 7);
  const remainingDays = days % 7;
  let count = fullWeeks * 5;
  for (let offset = 0; offset < remainingDays; offset += 1) {
    const weekday = (start.getUTCDay() + offset) % 7;
    if (weekday !== 0 && weekday !== 6) count += 1;
  }
  for (const holiday of holidays) {
    if (holiday < from || holiday > to) continue;
    const weekday = new Date(`${holiday}T00:00:00.000Z`).getUTCDay();
    if (weekday !== 0 && weekday !== 6) count -= 1;
  }
  return count;
}

export function reserveStart(from, induction, holidays) {
  let date = from;
  let remaining = induction;
  while (remaining > 0) {
    date = addDays(date, -1);
    const weekday = new Date(`${date}T00:00:00.000Z`).getUTCDay();
    if (weekday !== 0 && weekday !== 6 && !holidays.has(date)) remaining -= 1;
  }
  return date;
}
