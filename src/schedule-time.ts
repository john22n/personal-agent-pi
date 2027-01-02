import { Temporal } from "@js-temporal/polyfill";

export type ReportingWindow = {
  todayStart: number;
  windowStart: number;
  now: number;
};

export function firstReportingDay(today: string | Temporal.PlainDate) {
  return Temporal.PlainDate.from(today).subtract({ days: 6 });
}

export function localDay(epoch: number, zone: string) {
  return Temporal.Instant.fromEpochMilliseconds(epoch)
    .toZonedDateTimeISO(zone)
    .toPlainDate()
    .toString();
}

/** The editor and runner resolve the same wall-clock rule, including non-hour clock changes. */
export function resolveTime(date: string, time: string, zone: string): number {
  if (
    !/^\d{4}-\d\d-\d\d$/.test(date) ||
    !/^\d\d:\d\d$/.test(time) ||
    !/^[A-Za-z][\w.+/-]*$/.test(zone)
  )
    return NaN;
  try {
    const wall = Temporal.PlainDateTime.from(`${date}T${time}`);
    const first = wall.toZonedDateTime(zone, { disambiguation: "earlier" });
    if (first.toPlainDateTime().equals(wall)) return first.epochMilliseconds;
    // Inside a gap, 'earlier' lands before the jump. Use the transition itself, not the shifted minute.
    return first.getTimeZoneTransition("next")?.epochMilliseconds ?? NaN;
  } catch {
    return NaN;
  }
}
