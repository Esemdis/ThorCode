import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  USER_SETTINGS_MAX_KEYS, USER_SETTINGS_MAX_BYTES, userSettingsLimitProblem,
} = require('./userSettingsLimits.js');

const settingsLimitsKeys = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]));

// Every key concert-map and travel-bag store, at their largest.
const settingsLimitsRealClientBlob = {
  themeMode: 'dark', weatherDetail: 'detailed', timelineEnabled: true, showPinBadges: true,
  reachableMode: 'train', playlistService: 'spotify', weeklyRecap: true,
  timeZone: 'America/Argentina/ComodRivadavia', homeCityId: 123456,
  travelExportLoadout: { columns: Array.from({ length: 17 }, (_, i) => `column${i}`), orderBy: 'category', includeWorn: true, includeNotPacked: true, summary: true },
  travelExportTrip: { columns: Array.from({ length: 17 }, (_, i) => `column${i}`), orderBy: 'category', includeWorn: true, includeNotPacked: true, summary: true },
};

// {"a":"..."} costs 8 bytes around the value.
const settingsLimitsOfBytes = (total, filler = 'x') => ({ a: filler.repeat(total - 8) });

describe('userSettingsLimitProblem', () => {
  it('accepts every key concert-map and travel-bag store, at their largest', () => {
    expect(userSettingsLimitProblem(settingsLimitsRealClientBlob)).toBeNull();
  });

  it('allows 50 keys and refuses a 51st', () => {
    expect(userSettingsLimitProblem(settingsLimitsKeys(USER_SETTINGS_MAX_KEYS))).toBeNull();
    expect(userSettingsLimitProblem(settingsLimitsKeys(USER_SETTINGS_MAX_KEYS + 1)))
      .toBe('settings can hold at most 50 keys');
  });

  it('allows exactly 16 KB and refuses one byte more', () => {
    const atLimit = settingsLimitsOfBytes(USER_SETTINGS_MAX_BYTES);
    expect(Buffer.byteLength(JSON.stringify(atLimit))).toBe(USER_SETTINGS_MAX_BYTES);
    expect(userSettingsLimitProblem(atLimit)).toBeNull();
    expect(userSettingsLimitProblem(settingsLimitsOfBytes(USER_SETTINGS_MAX_BYTES + 1)))
      .toBe('settings can be at most 16 KB');
  });

  it('counts an emoji as its UTF-8 bytes, not its string length', () => {
    // 4,096 emoji are 8,192 UTF-16 units but 16,384 bytes; with the 8 of
    // wrapping that is over the bound although .length is under it.
    const emoji = { a: '😀'.repeat(4096) };
    expect(JSON.stringify(emoji).length).toBeLessThan(USER_SETTINGS_MAX_BYTES);
    expect(userSettingsLimitProblem(emoji)).toBe('settings can be at most 16 KB');
  });
});
