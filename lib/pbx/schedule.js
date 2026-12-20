/**
 * Whether a schedule is in force at a moment. Pure. A schedule is
 * `{ always: true }`, or `{ timezone, windows: [{ days: [1..7], from, to }] }`
 * with day 1 as Monday and times as HH:MM in the schedule's time zone. A
 * window whose `to` is not after its `from` runs past midnight, and its days
 * name the day it starts on. `closed`, when given, lists dates (YYYY-MM-DD in
 * the zone) on which the schedule is not in force at any hour, and a window
 * that starts on one does not open.
 */

const WEEKDAYS = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

/** The weekday (1 = Monday) and minute of the day of `at` in a time zone. */
export function localDayAndMinute(at, timeZone) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(at);
  const part = (type) => parts.find((p) => p.type === type)?.value;
  return { day: WEEKDAYS[part('weekday')], minute: Number(part('hour')) * 60 + Number(part('minute')) };
}

const minutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

/** The date of `at` in a time zone, as YYYY-MM-DD. */
export function localDate(at, timeZone) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at);
  const part = (type) => parts.find((p) => p.type === type)?.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/** The date before a YYYY-MM-DD date. */
export function dayBefore(date) {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10);
}

export function scheduleInForce(schedule, at = new Date()) {
  if (!schedule || schedule.always === true) return true;
  if (!schedule.timezone || !Array.isArray(schedule.windows)) return false;
  let local;
  let today = null;
  try {
    local = localDayAndMinute(at, schedule.timezone);
    if (Array.isArray(schedule.closed) && schedule.closed.length) today = localDate(at, schedule.timezone);
  } catch {
    return false;
  }
  if (today && schedule.closed.includes(today)) return false;
  const yesterdayClosed = Boolean(today) && schedule.closed.includes(dayBefore(today));
  const yesterday = local.day === 1 ? 7 : local.day - 1;
  return schedule.windows.some((window) => {
    const from = minutes(window.from);
    const to = minutes(window.to);
    const days = window.days || [];
    if (to > from) return days.includes(local.day) && local.minute >= from && local.minute < to;
    // Past midnight: the late part belongs to the start day, the early part to the day after.
    return (days.includes(local.day) && local.minute >= from) || (!yesterdayClosed && days.includes(yesterday) && local.minute < to);
  });
}
