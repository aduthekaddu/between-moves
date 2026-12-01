import { currentTimeZoneNames } from './current-time-zone-names';

/** The current IANA name for a zone name `Intl` reports. A browser reports Asia/Calcutta for Asia/Kolkata. */
export function currentTimeZoneName(timeZone: string): string {
  return currentTimeZoneNames.get(timeZone) ?? timeZone;
}
