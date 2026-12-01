import { SEASON_WINDOW_MS, type NightRecurrence } from '../seasons';
import { DomainError } from '../shared/errors';

export const DEFAULT_NIGHT_DURATION_MS = 2 * 60 * 60 * 1_000;

export interface MaterializedNight {
  readonly nightId: string;
  readonly scheduledStart: Date;
  readonly scheduledEnd: Date;
}

interface CalendarParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
}

function zonedParts(instant: Date, timeZone: string): CalendarParts {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value);
  return {
    year: value('year'),
    month: value('month'),
    day: value('day'),
    hour: value('hour'),
    minute: value('minute'),
  };
}

function offsetAt(instantMs: number, timeZone: string): number {
  const parts = zonedParts(new Date(instantMs), timeZone);
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute) - instantMs;
}

/** Whether `parts` name a minute that exists on the calendar (no Feb 30, no hour 24). */
function isCalendarMinute(parts: CalendarParts, wallClockMs: number): boolean {
  const date = new Date(wallClockMs);
  return (
    date.getUTCFullYear() === parts.year &&
    date.getUTCMonth() === parts.month - 1 &&
    date.getUTCDate() === parts.day &&
    date.getUTCHours() === parts.hour &&
    date.getUTCMinutes() === parts.minute
  );
}

/**
 * The instant a House clock shows `parts`. A minute that a spring-forward skips resolves to the
 * same minute after the change (02:30 becomes 03:30 when 02:00 jumps to 03:00), as calendars do.
 */
function wallClockInstant(parts: CalendarParts, timeZone: string): Date {
  const wallClockMs = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  if (!isCalendarMinute(parts, wallClockMs)) {
    throw new DomainError('validation_failed', 'Night recurrence falls on an invalid local time');
  }
  const firstOffset = offsetAt(wallClockMs, timeZone);
  const secondOffset = offsetAt(wallClockMs - firstOffset, timeZone);
  const instant = new Date(wallClockMs - secondOffset);
  const resolved = zonedParts(instant, timeZone);
  if (
    Object.keys(parts).every(
      (key) => resolved[key as keyof CalendarParts] === parts[key as keyof CalendarParts],
    )
  ) {
    return instant;
  }
  // In a gap the two probes see the offsets on either side; the earlier, smaller one moves the
  // minute forward by the gap length.
  return new Date(wallClockMs - Math.min(firstOffset, secondOffset));
}

/** [BM-020] Resolve one House-local minute to its UTC instant. */
export function houseLocalDateTimeToInstant(localDateTime: string, timeZone: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(localDateTime);
  if (match === null) {
    throw new DomainError('validation_failed', 'Night date and time are invalid');
  }
  const [, year, month, day, hour, minute] = match;
  return wallClockInstant(
    {
      year: Number(year),
      month: Number(month),
      day: Number(day),
      hour: Number(hour),
      minute: Number(minute),
    },
    timeZone,
  );
}

type CalendarDate = Pick<CalendarParts, 'year' | 'month' | 'day'>;

const DAY_MS = 86_400_000;

function addCalendarDays(input: CalendarDate, days: number): CalendarDate {
  const date = new Date(Date.UTC(input.year, input.month - 1, input.day + days));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

function calendarDateText({ year, month, day }: CalendarDate): string {
  const pad = (value: number, width: number) => String(value).padStart(width, '0');
  return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`;
}

/** [BM-019] The `YYYY-MM-DD` date the House's own clock shows at `instant`. */
export function houseLocalDate(instant: Date, timeZone: string): string {
  return calendarDateText(zonedParts(instant, timeZone));
}

/**
 * [BM-019] The first instant of a House-local `YYYY-MM-DD` date: its local midnight, or the end
 * of the clock change when one skips midnight.
 */
export function houseDayStart(date: string, timeZone: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const midnightMs =
    match === null
      ? Number.NaN
      : Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (Number.isNaN(midnightMs) || new Date(midnightMs).toISOString().slice(0, 10) !== date) {
    throw new DomainError('validation_failed', 'Season start date is invalid');
  }
  // At most one clock change falls near a midnight, so the offsets two days either side are the
  // only ones the day can start under. The earliest candidate still on `date` is its start.
  const starts = [
    offsetAt(midnightMs - 2 * DAY_MS, timeZone),
    offsetAt(midnightMs + 2 * DAY_MS, timeZone),
  ]
    .map((offset) => midnightMs - offset)
    .filter((instantMs) => houseLocalDate(new Date(instantMs), timeZone) === date);
  if (starts.length === 0) {
    throw new DomainError(
      'validation_failed',
      'Season start date does not exist in the House time zone',
    );
  }
  return new Date(Math.min(...starts));
}

interface NightInterval {
  readonly scheduledStart: Date;
  readonly scheduledEnd: Date;
}

/** [BM-020] A Night belongs inside its Season: it starts and ends within the Season's window. */
export function nightFitsSeason(
  night: NightInterval,
  season: { readonly startsAt: Date; readonly endsAt: Date },
): boolean {
  return night.scheduledStart >= season.startsAt && night.scheduledEnd <= season.endsAt;
}

/** The four weekly Nights from the first `recurrence` minute at or after `seasonStartsAt`. */
function weeklyNights(input: {
  readonly seasonStartsAt: Date;
  readonly recurrence: NightRecurrence;
  readonly timeZone: string;
}): readonly NightInterval[] {
  const localStart = zonedParts(input.seasonStartsAt, input.timeZone);
  const localStartDay = new Date(
    Date.UTC(localStart.year, localStart.month - 1, localStart.day),
  ).getUTCDay();
  const [hour, minute] = input.recurrence.localTime.split(':').map(Number) as [number, number];
  let first = addCalendarDays(localStart, (input.recurrence.weekday - localStartDay + 7) % 7);
  if (wallClockInstant({ ...first, hour, minute }, input.timeZone) < input.seasonStartsAt) {
    first = addCalendarDays(first, 7);
  }
  return [0, 1, 2, 3].map((week) => {
    const scheduledStart = wallClockInstant(
      { ...addCalendarDays(first, week * 7), hour, minute },
      input.timeZone,
    );
    return {
      scheduledStart,
      scheduledEnd: new Date(scheduledStart.getTime() + DEFAULT_NIGHT_DURATION_MS),
    };
  });
}

type OpeningRefusal = 'first_night_started' | 'last_night_ends_after_season';

/** [BM-019] [BM-020] Why a Season with these Nights cannot open at `publishedAt`, or null. */
function openingRefusal(input: {
  readonly nights: readonly NightInterval[];
  readonly seasonStartsAt: Date;
  readonly seasonEndsAt: Date;
  readonly publishedAt: Date;
}): OpeningRefusal | null {
  if ((input.nights[0] as NightInterval).scheduledStart < input.publishedAt) {
    return 'first_night_started';
  }
  const season = { startsAt: input.seasonStartsAt, endsAt: input.seasonEndsAt };
  return input.nights.every((night) => nightFitsSeason(night, season))
    ? null
    : 'last_night_ends_after_season';
}

/** The first House-local start date from `from` that a Season opened at `publishedAt` can use. */
function firstWorkingDate(
  from: CalendarDate,
  input: {
    readonly publishedAt: Date;
    readonly recurrence: NightRecurrence;
    readonly timeZone: string;
  },
): CalendarDate {
  // Of any seven days in a row, the first Night has passed on at most one and the last Night
  // overruns the Season on at most one, so a week always holds a date that works.
  for (let day = 0; day < 7; day += 1) {
    const date = addCalendarDays(from, day);
    const seasonStartsAt = houseDayStart(calendarDateText(date), input.timeZone);
    const refusal = openingRefusal({
      nights: weeklyNights({ ...input, seasonStartsAt }),
      seasonStartsAt,
      seasonEndsAt: new Date(seasonStartsAt.getTime() + SEASON_WINDOW_MS),
      publishedAt: input.publishedAt,
    });
    if (refusal === null) return date;
  }
  throw new Error('No start date in the next week can open this Season');
}

function longDate({ year, month, day }: CalendarDate): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(Date.UTC(year, month - 1, day));
}

/**
 * [BM-020] [DR-SEASON-03] Expand a four-week House-local recurrence into UTC intervals.
 * [BM-019] A Season published at `publishedAt` must not have a first Night that already started,
 * and every Night must end by the Season's end. A refusal names the nearest start date that works.
 */
export function materializeNightSchedule(input: {
  readonly ids: readonly [string, string, string, string];
  readonly seasonStartsAt: Date;
  readonly seasonEndsAt: Date;
  readonly publishedAt: Date;
  readonly recurrence: NightRecurrence;
  readonly timeZone: string;
}): readonly MaterializedNight[] {
  const nights = weeklyNights(input);
  const refusal = openingRefusal({ ...input, nights });
  if (refusal === 'first_night_started') {
    const today = zonedParts(input.publishedAt, input.timeZone);
    throw new DomainError(
      'validation_failed',
      `The first Night has already started. Choose a start date of ${longDate(firstWorkingDate(today, input))}.`,
    );
  }
  if (refusal === 'last_night_ends_after_season') {
    const nextDay = addCalendarDays(zonedParts(input.seasonStartsAt, input.timeZone), 1);
    throw new DomainError(
      'validation_failed',
      `The last Night would end after the Season ends. Choose a start date of ${longDate(firstWorkingDate(nextDay, input))}.`,
    );
  }
  if (
    new Set(input.ids).size !== input.ids.length ||
    input.ids.some((nightId) => nightId.length === 0)
  ) {
    throw new DomainError('validation_failed', 'Charter recurrence must produce four Nights');
  }
  return nights.map((night, index) => ({ nightId: input.ids[index] as string, ...night }));
}
