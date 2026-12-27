export const TIMEZONES = [
  'Asia/Shanghai',
  'Asia/Hong_Kong',
  'Asia/Tokyo',
  'UTC',
  'America/Los_Angeles',
  'America/New_York',
  'Europe/London',
];

export interface DateRange {
  start: string;
  end: string;
  timezone: string;
  precision: 'date' | 'datetime-local';
}

export function emptyRange(timezone = TIMEZONES[0]): DateRange {
  return { start: '', end: '', timezone, precision: 'date' };
}

const formatters = new Map<string, Intl.DateTimeFormat>();

// Calendar days belong to the selected site query zone, not the browser's zone.
export function todayIn(timezone: string, now = new Date()) {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('sv-SE', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    formatters.set(timezone, formatter);
  }
  return formatter.format(now);
}

export function rangeIssue(range: DateRange, today = todayIn(range.timezone)) {
  const { start, end, precision } = range;
  if (!start || !end) return 'incomplete';
  if (start.substring(0, 10) > today || end.substring(0, 10) > today) return 'future';
  if (end < start || (precision === 'datetime-local' && start === end)) return 'invalid';
  return null;
}
