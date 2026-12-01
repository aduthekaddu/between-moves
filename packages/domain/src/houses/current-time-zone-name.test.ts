import { describe, expect, it } from 'vitest';
import { currentTimeZoneName } from './current-time-zone-name';
import { validateCreateHouseCommand } from './house';

describe('currentTimeZoneName', () => {
  it.each([
    ['Asia/Calcutta', 'Asia/Kolkata'],
    ['Europe/Kiev', 'Europe/Kyiv'],
    ['Asia/Saigon', 'Asia/Ho_Chi_Minh'],
    ['America/Godthab', 'America/Nuuk'],
    ['America/Buenos_Aires', 'America/Argentina/Buenos_Aires'],
  ])('[BM-011] names the current IANA zone for the old ICU id %s', (icuId, expected) => {
    expect(currentTimeZoneName(icuId)).toBe(expected);
  });

  it.each(['Asia/Kolkata', 'Europe/London', 'UTC', 'Europe/Amsterdam', 'Arctic/Longyearbyen'])(
    '[BM-011] keeps the current zone name %s',
    (timeZone) => {
      expect(currentTimeZoneName(timeZone)).toBe(timeZone);
    },
  );

  it('[BM-011] names a valid, same-zone IANA name for every zone the runtime reports', () => {
    for (const icuId of Intl.supportedValuesOf('timeZone')) {
      const current = currentTimeZoneName(icuId);
      expect(validateCreateHouseCommand({ name: 'House', timeZone: current }).timeZone).toBe(
        current,
      );
      expect(new Intl.DateTimeFormat('en', { timeZone: current }).resolvedOptions().timeZone).toBe(
        icuId,
      );
    }
  });
});
