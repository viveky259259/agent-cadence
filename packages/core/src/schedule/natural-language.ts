import * as chrono from "chrono-node";
import { ScheduleSpec } from "@agents-clock/extension-sdk";

const WEEKDAY_MAP: Record<string, string> = {
  sun: "SU",
  sunday: "SU",
  mon: "MO",
  monday: "MO",
  tue: "TU",
  tues: "TU",
  tuesday: "TU",
  wed: "WE",
  wednesday: "WE",
  thu: "TH",
  thur: "TH",
  thursday: "TH",
  fri: "FR",
  friday: "FR",
  sat: "SA",
  saturday: "SA",
};

export function parseDurationMs(input: string): number {
  const trimmed = input.trim().toLowerCase();
  const match = trimmed.match(
    /^(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)$/i
  );
  if (!match) {
    throw new Error(`Invalid duration "${input}"`);
  }
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (unit === "ms") return Math.round(amount);
  if (unit.startsWith("s")) return Math.round(amount * 1000);
  if (unit.startsWith("m")) return Math.round(amount * 60_000);
  if (unit.startsWith("h")) return Math.round(amount * 3_600_000);
  if (unit.startsWith("d")) return Math.round(amount * 86_400_000);
  if (unit.startsWith("w")) return Math.round(amount * 7 * 86_400_000);
  throw new Error(`Unsupported duration unit "${unit}"`);
}

function parseTimeOfDay(raw: string): { hour: number; minute: number } {
  const m = raw.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
  if (!m) {
    throw new Error(`Invalid time of day "${raw}"`);
  }
  let hour = Number(m[1]);
  const minute = m[2] ? Number(m[2]) : 0;
  const ampm = m[3]?.toLowerCase();
  if (ampm === "pm" && hour < 12) hour += 12;
  if (ampm === "am" && hour === 12) hour = 0;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new Error(`Out-of-range time "${raw}"`);
  }
  return { hour, minute };
}

/**
 * Parses natural-language schedule expressions, explicit cron expressions,
 * or RRULE strings into a typed `ScheduleSpec`.
 */
export function parseNaturalSchedule(
  text: string,
  nowMs: number = Date.now(),
  defaultTimezone: string = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
): ScheduleSpec {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error("Schedule expression cannot be empty");
  }

  // Raw RRULE support
  if (/^(RRULE:)?FREQ=/i.test(trimmed)) {
    const clean = trimmed.replace(/^RRULE:/i, "");
    const dt = Temporal.Instant.fromEpochMilliseconds(nowMs)
      .toZonedDateTimeISO(defaultTimezone)
      .toPlainDateTime()
      .toString();
    return {
      kind: "rrule",
      rrule: clean,
      dtstart: dt,
      timezone: defaultTimezone,
    };
  }

  // Relative: "<duration> after task <taskId>"
  const relMatch = trimmed.match(
    /^(\d+\s*(?:ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days))\s+after\s+task\s+([a-zA-Z0-9._-]+)(?:\s+(done|failed|any_finished))?$/i
  );
  if (relMatch) {
    return {
      kind: "relative",
      offsetMs: parseDurationMs(relMatch[1]),
      afterTaskId: relMatch[2],
      onOutcome: (relMatch[3]?.toLowerCase() as "done" | "failed" | "any_finished") || "done",
    };
  }

  // Raw 5-field cron expression (every field must contain cron tokens)
  const cronParts = trimmed.split(/\s+/);
  if (
    cronParts.length === 5 &&
    cronParts.slice(0, 4).every((f) => /^[\d*/,-]+$/.test(f)) &&
    /^[\d*/,-]+$|^(?:sun|mon|tue|wed|thu|fri|sat)(?:-(?:sun|mon|tue|wed|thu|fri|sat))?$/i.test(
      cronParts[4]
    )
  ) {
    return {
      kind: "cron",
      expr: trimmed,
      timezone: defaultTimezone,
    };
  }

  // "in <duration>"
  const inMatch = trimmed.match(
    /^in\s+(\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks))$/i
  );
  if (inMatch) {
    const targetMs = nowMs + parseDurationMs(inMatch[1]);
    return {
      kind: "one_off",
      at: new Date(targetMs).toISOString(),
      timezone: defaultTimezone,
    };
  }

  // "every N minutes" or "every N hours"
  const everyNMin = trimmed.match(/^every\s+(\d+)\s*(?:m|min|mins|minute|minutes)$/i);
  if (everyNMin) {
    const n = Number(everyNMin[1]);
    return { kind: "cron", expr: `*/${n} * * * *`, timezone: defaultTimezone };
  }
  const everyNHour = trimmed.match(/^every\s+(\d+)\s*(?:h|hr|hrs|hour|hours)$/i);
  if (everyNHour) {
    const n = Number(everyNHour[1]);
    return { kind: "cron", expr: `0 */${n} * * *`, timezone: defaultTimezone };
  }

  // "every day at HH:MM [TZ]"
  const dailyMatch = trimmed.match(
    /^every\s+day\s+at\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)(?:\s+([A-Za-z_]+\/[A-Za-z0-9_+-]+|UTC))?$/i
  );
  if (dailyMatch) {
    const { hour, minute } = parseTimeOfDay(dailyMatch[1]);
    const tz = dailyMatch[2] || defaultTimezone;
    return { kind: "cron", expr: `${minute} ${hour} * * *`, timezone: tz };
  }

  // "every weekday at HH:MM [TZ]"
  const weekdayMatch = trimmed.match(
    /^every\s+weekday\s+at\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)(?:\s+([A-Za-z_]+\/[A-Za-z0-9_+-]+|UTC))?$/i
  );
  if (weekdayMatch) {
    const { hour, minute } = parseTimeOfDay(weekdayMatch[1]);
    const tz = weekdayMatch[2] || defaultTimezone;
    return { kind: "cron", expr: `${minute} ${hour} * * 1-5`, timezone: tz };
  }

  // "every <weekday> at HH:MM [TZ]"
  const weeklyMatch = trimmed.match(
    /^every\s+([a-z]+)\s+at\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)(?:\s+([A-Za-z_]+\/[A-Za-z0-9_+-]+|UTC))?$/i
  );
  if (weeklyMatch) {
    const byDay = WEEKDAY_MAP[weeklyMatch[1].toLowerCase()];
    if (byDay) {
      const { hour, minute } = parseTimeOfDay(weeklyMatch[2]);
      const tz = weeklyMatch[3] || defaultTimezone;
      const zoned = Temporal.Instant.fromEpochMilliseconds(nowMs)
        .toZonedDateTimeISO(tz)
        .with({ hour, minute, second: 0, millisecond: 0 });
      return {
        kind: "rrule",
        rrule: `FREQ=WEEKLY;BYDAY=${byDay}`,
        dtstart: zoned.toPlainDateTime().toString(),
        timezone: tz,
      };
    }
  }

  // ISO timestamp
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(trimmed)) {
    return {
      kind: "one_off",
      at: trimmed,
      timezone: defaultTimezone,
    };
  }

  // Fallback to chrono-node natural language date parsing
  const parsedDate = chrono.parseDate(trimmed, new Date(nowMs));
  if (parsedDate) {
    return {
      kind: "one_off",
      at: parsedDate.toISOString(),
      timezone: defaultTimezone,
    };
  }

  throw new Error(`Could not parse schedule expression: "${text}"`);
}
