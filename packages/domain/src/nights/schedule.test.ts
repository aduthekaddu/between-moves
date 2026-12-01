import { describe, expect, it } from 'vitest';
import type { NightRecurrence } from '../seasons';
import {
  houseDayStart,
  houseLocalDate,
  houseLocalDateTimeToInstant,
  materializeNightSchedule,
  nightFitsSeason,
} from './schedule';

const ids = [
  '01941f29-7c00-7000-8000-000000000901',
  '01941f29-7c00-7000-8000-000000000902',
  '01941f29-7c00-7000-8000-000000000903',
  '01941f29-7c00-7000-8000-000000000904',
] as const;

describe('Between Moves Night schedule materialization', () => {
  it('[BM-020] [DR-SEASON-03] creates four weekly House-local intervals', () => {
    const schedule = materializeNightSchedule({
      ids,
      seasonStartsAt: new Date('2026-09-04T00:00:00.000Z'),
      publishedAt: new Date('2026-09-04T00:00:00.000Z'),
      seasonEndsAt: new Date('2026-10-02T00:00:00.000Z'),
      recurrence: { weekday: 5, localTime: '19:30', count: 4 },
      timeZone: 'Asia/Kolkata',
    });

    expect(schedule.map((night) => night.scheduledStart.toISOString())).toEqual([
      '2026-09-04T14:00:00.000Z',
      '2026-09-11T14:00:00.000Z',
      '2026-09-18T14:00:00.000Z',
      '2026-09-25T14:00:00.000Z',
    ]);
    expect(
      schedule.every(
        (night) => night.scheduledEnd.getTime() - night.scheduledStart.getTime() === 7_200_000,
      ),
    ).toBe(true);
  });

  it('[BM-020] preserves the local wall time across a daylight-saving transition', () => {
    const schedule = materializeNightSchedule({
      ids,
      seasonStartsAt: new Date('2026-10-23T00:00:00.000Z'),
      publishedAt: new Date('2026-10-23T00:00:00.000Z'),
      seasonEndsAt: new Date('2026-11-20T00:00:00.000Z'),
      recurrence: { weekday: 0, localTime: '19:30', count: 4 },
      timeZone: 'America/Toronto',
    });

    expect(schedule.map((night) => night.scheduledStart.toISOString())).toEqual([
      '2026-10-25T23:30:00.000Z',
      '2026-11-02T00:30:00.000Z',
      '2026-11-09T00:30:00.000Z',
      '2026-11-16T00:30:00.000Z',
    ]);
  });

  it('[BM-020] refuses a Season whose last Night would start after the Season ends', () => {
    expect(() =>
      materializeNightSchedule({
        ids,
        seasonStartsAt: new Date('2026-10-25T00:00:00.000Z'),
        publishedAt: new Date('2026-10-25T00:00:00.000Z'),
        seasonEndsAt: new Date('2026-11-22T00:00:00.000Z'),
        recurrence: { weekday: 6, localTime: '19:30', count: 4 },
        timeZone: 'America/Toronto',
      }),
    ).toThrow(
      expect.objectContaining({
        code: 'validation_failed',
        message:
          'The last Night would end after the Season ends. Choose a start date of 25 October 2026.',
      }),
    );
  });

  it('[BM-020] counts a Night that ends at the Season end as inside it', () => {
    expect(
      nightFitsSeason(
        {
          scheduledStart: new Date('2026-10-01T22:00:00.000Z'),
          scheduledEnd: new Date('2026-10-02T00:00:00.000Z'),
        },
        {
          startsAt: new Date('2026-09-04T00:00:00.000Z'),
          endsAt: new Date('2026-10-02T00:00:00.000Z'),
        },
      ),
    ).toBe(true);
    expect(
      nightFitsSeason(
        {
          scheduledStart: new Date('2026-10-01T22:00:00.000Z'),
          scheduledEnd: new Date('2026-10-02T00:00:00.001Z'),
        },
        {
          startsAt: new Date('2026-09-04T00:00:00.000Z'),
          endsAt: new Date('2026-10-02T00:00:00.000Z'),
        },
      ),
    ).toBe(false);
    expect(
      nightFitsSeason(
        {
          scheduledStart: new Date('2026-09-03T23:59:59.999Z'),
          scheduledEnd: new Date('2026-09-04T02:00:00.000Z'),
        },
        {
          startsAt: new Date('2026-09-04T00:00:00.000Z'),
          endsAt: new Date('2026-10-02T00:00:00.000Z'),
        },
      ),
    ).toBe(false);
  });

  it('[BM-020] resolves a House-local reschedule minute to UTC', () => {
    expect(houseLocalDateTimeToInstant('2026-11-07T19:30', 'America/Toronto').toISOString()).toBe(
      '2026-11-08T00:30:00.000Z',
    );
  });
});

const fourWeeksMs = 28 * 86_400_000;
const friday = { weekday: 5, localTime: '19:30', count: 4 } as const;

function openingSchedule(
  startDate: string,
  publishedAt: Date,
  timeZone: string,
  recurrence: NightRecurrence = friday,
) {
  const seasonStartsAt = houseDayStart(startDate, timeZone);
  return materializeNightSchedule({
    ids,
    seasonStartsAt,
    seasonEndsAt: new Date(seasonStartsAt.getTime() + fourWeeksMs),
    publishedAt,
    recurrence,
    timeZone,
  });
}

const lateFriday = { weekday: 5, localTime: '23:30', count: 4 } as const;

describe.each([
  { timeZone: 'Pacific/Pago_Pago', saturdayStart: '2026-09-05T11:00:00.000Z' },
  { timeZone: 'Pacific/Kiritimati', saturdayStart: '2026-09-04T10:00:00.000Z' },
  { timeZone: 'Asia/Kolkata', saturdayStart: '2026-09-04T18:30:00.000Z' },
  { timeZone: 'UTC', saturdayStart: '2026-09-05T00:00:00.000Z' },
])('Season opening on the $timeZone calendar', ({ timeZone, saturdayStart }) => {
  const local = (minute: string) => houseLocalDateTimeToInstant(minute, timeZone);

  it('[BM-019] starts the chosen date at House-local midnight', () => {
    expect(houseDayStart('2026-09-05', timeZone).toISOString()).toBe(saturdayStart);
  });

  it('[BM-019] opens on a non-Night day with today’s date and four Nights inside the window', () => {
    const publishedAt = local('2026-09-05T10:00');
    const today = houseLocalDate(publishedAt, timeZone);
    const seasonStartsAt = houseDayStart(today, timeZone);
    const schedule = openingSchedule(today, publishedAt, timeZone);

    expect(today).toBe('2026-09-05');
    expect(schedule.map((night) => night.scheduledStart)).toEqual([
      local('2026-09-11T19:30'),
      local('2026-09-18T19:30'),
      local('2026-09-25T19:30'),
      local('2026-10-02T19:30'),
    ]);
    expect(
      schedule.every(
        (night) =>
          night.scheduledStart >= seasonStartsAt &&
          night.scheduledEnd.getTime() <= seasonStartsAt.getTime() + fourWeeksMs,
      ),
    ).toBe(true);
  });

  it('[BM-019] refuses an opening after the first Night started and names the earliest date that works', () => {
    const publishedAt = local('2026-09-04T20:00');

    expect(() => openingSchedule('2026-09-04', publishedAt, timeZone)).toThrow(
      expect.objectContaining({
        code: 'validation_failed',
        message: 'The first Night has already started. Choose a start date of 5 September 2026.',
      }),
    );
    expect(openingSchedule('2026-09-05', publishedAt, timeZone)[0]?.scheduledStart).toEqual(
      local('2026-09-11T19:30'),
    );
  });

  it('[BM-019] names today when an earlier start date put the first Night in the past', () => {
    expect(() => openingSchedule('2026-08-30', local('2026-09-10T12:00'), timeZone)).toThrow(
      'Choose a start date of 10 September 2026.',
    );
  });

  it('[BM-020] refuses a start date whose last Night would end after the Season ends, and names the next date that works', () => {
    const publishedAt = local('2026-09-05T10:00');

    expect(() => openingSchedule('2026-09-05', publishedAt, timeZone, lateFriday)).toThrow(
      expect.objectContaining({
        code: 'validation_failed',
        message:
          'The last Night would end after the Season ends. Choose a start date of 6 September 2026.',
      }),
    );
    const schedule = openingSchedule('2026-09-06', publishedAt, timeZone, lateFriday);
    expect(schedule.map((night) => night.scheduledStart)).toEqual([
      local('2026-09-11T23:30'),
      local('2026-09-18T23:30'),
      local('2026-09-25T23:30'),
      local('2026-10-02T23:30'),
    ]);
  });

  it('[BM-019] names a start date past the day whose last Night would end after the Season', () => {
    const publishedAt = local('2026-09-04T23:45');

    expect(() => openingSchedule('2026-09-04', publishedAt, timeZone, lateFriday)).toThrow(
      'The first Night has already started. Choose a start date of 6 September 2026.',
    );
    expect(() => openingSchedule('2026-09-05', publishedAt, timeZone, lateFriday)).toThrow(
      'The last Night would end after the Season ends.',
    );
    expect(openingSchedule('2026-09-06', publishedAt, timeZone, lateFriday)).toHaveLength(4);
  });
});

describe('Season opening across a fall-back', () => {
  const timeZone = 'Europe/London';
  const publishedAt = houseLocalDateTimeToInstant('2026-10-10T10:00', timeZone);

  it('[BM-020] refuses a last Night that ends after the Season ends at 23:00 House time', () => {
    expect(() =>
      openingSchedule('2026-10-10', publishedAt, timeZone, {
        weekday: 5,
        localTime: '21:30',
        count: 4,
      }),
    ).toThrow(
      'The last Night would end after the Season ends. Choose a start date of 11 October 2026.',
    );
  });

  it('[BM-020] opens when the last Night ends exactly at the Season end', () => {
    const schedule = openingSchedule('2026-10-10', publishedAt, timeZone, {
      weekday: 5,
      localTime: '21:00',
      count: 4,
    });
    expect(schedule[3]?.scheduledEnd).toEqual(new Date('2026-11-06T23:00:00.000Z'));
  });
});

describe('House-local calendar days', () => {
  it('[BM-019] reads today from the House clock, not the server clock', () => {
    const evening = new Date('2026-11-04T20:00:00.000Z');

    expect(houseLocalDate(evening, 'Asia/Kolkata')).toBe('2026-11-05');
    expect(houseLocalDate(evening, 'America/Los_Angeles')).toBe('2026-11-04');
  });

  it('[BM-019] starts a day that has no midnight at its first minute', () => {
    expect(houseDayStart('2026-04-24', 'Africa/Cairo').toISOString()).toBe(
      '2026-04-23T22:00:00.000Z',
    );
  });

  it('[BM-019] rejects a value that is not a calendar date', () => {
    expect(() => houseDayStart('2026-02-30', 'UTC')).toThrow(
      expect.objectContaining({ code: 'validation_failed' }),
    );
  });
});

describe('A House-local minute that a spring-forward skips', () => {
  it('[BM-020] moves to the same minute after the clock change', () => {
    expect(houseLocalDateTimeToInstant('2026-03-08T02:30', 'America/New_York').toISOString()).toBe(
      '2026-03-08T07:30:00.000Z',
    );
    expect(houseLocalDateTimeToInstant('2026-03-08T02:00', 'America/New_York').toISOString()).toBe(
      '2026-03-08T07:00:00.000Z',
    );
    expect(
      houseLocalDateTimeToInstant('2026-10-04T02:15', 'Australia/Lord_Howe').toISOString(),
    ).toBe('2026-10-03T15:45:00.000Z');
  });

  const timeZone = 'America/New_York';
  const sunday = { weekday: 0, localTime: '02:30', count: 4 } as const;
  const open = (startDate: string, publishedAt: Date) => {
    const seasonStartsAt = houseDayStart(startDate, timeZone);
    return materializeNightSchedule({
      ids,
      seasonStartsAt,
      seasonEndsAt: new Date(seasonStartsAt.getTime() + 28 * 86_400_000),
      publishedAt,
      recurrence: sunday,
      timeZone,
    });
  };

  it('[BM-020] holds a skipped Night one hour later on the House clock', () => {
    expect(
      open('2026-03-02', new Date('2026-03-01T08:00:00.000Z')).map((night) =>
        night.scheduledStart.toISOString(),
      ),
    ).toEqual([
      '2026-03-08T07:30:00.000Z',
      '2026-03-15T06:30:00.000Z',
      '2026-03-22T06:30:00.000Z',
      '2026-03-29T06:30:00.000Z',
    ]);
  });

  it('[BM-019] names a start date that then opens', () => {
    const publishedAt = new Date('2026-03-01T08:00:00.000Z');

    expect(() => open('2026-03-01', publishedAt)).toThrow(
      'The first Night has already started. Choose a start date of 2 March 2026',
    );
    expect(open('2026-03-02', publishedAt)).toHaveLength(4);
  });
});

describe('A House-local minute that is not on any calendar', () => {
  it.each(['2026-02-30T10:00', '2026-04-31T10:00', '2026-06-15T24:00', '2026-06-15T10:60'])(
    '[BM-020] refuses %s',
    (minute) => {
      expect(() => houseLocalDateTimeToInstant(minute, 'America/New_York')).toThrow(
        expect.objectContaining({
          code: 'validation_failed',
          message: 'Night recurrence falls on an invalid local time',
        }),
      );
    },
  );

  it('[BM-020] still moves a skipped minute forward and keeps a repeated one', () => {
    expect(houseLocalDateTimeToInstant('2026-03-08T02:30', 'America/New_York').toISOString()).toBe(
      '2026-03-08T07:30:00.000Z',
    );
    expect(houseLocalDateTimeToInstant('2026-11-01T01:30', 'America/New_York').toISOString()).toBe(
      '2026-11-01T05:30:00.000Z',
    );
  });
});
