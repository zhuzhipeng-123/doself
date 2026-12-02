type DailySchedule = {
  hour: number;
  minute: number;
  weekday?: string;
  timezone: string;
  from: number;
  to: number;
  limit: number;
  policy: 'skip' | 'latest' | 'all';
};

export function dailySlots(schedule: DailySchedule): string[] {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: schedule.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hourCycle: 'h23', hour: '2-digit', minute: '2-digit', weekday: 'short',
  });
  const minuteMs = 60_000;
  const end = Math.floor(schedule.to / minuteMs) * minuteMs;
  const start = Math.max(schedule.from, end - 31 * 24 * 60 * minuteMs);
  const slots = new Set<string>();
  for (let at = end; at > start && slots.size < schedule.limit; at -= minuteMs) {
    if (schedule.policy === 'skip' && at !== end) break;
    const parts = Object.fromEntries(formatter.formatToParts(at).map(part => [part.type, part.value]));
    if (Number(parts.hour) === schedule.hour && Number(parts.minute) === schedule.minute &&
        (schedule.weekday === undefined || schedule.weekday === parts.weekday)) {
      slots.add(`${parts.year}-${parts.month}-${parts.day}`);
      if (schedule.policy === 'latest') break;
    }
  }
  return [...slots].reverse();
}
