import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const { startOfTodayUtc } = createRequire(import.meta.url)('./startOfTodayUtc.js');

describe('startOfTodayUtc', () => {
  it('gives midnight UTC of the day it is asked about', () => {
    expect(startOfTodayUtc(new Date('2026-12-23T18:30:45.123Z')).toISOString()).toBe('2026-12-23T00:00:00.000Z');
    // The last millisecond of a day still belongs to that day.
    expect(startOfTodayUtc(new Date('2026-12-23T23:59:59.999Z')).toISOString()).toBe('2026-12-23T00:00:00.000Z');
  });

  it('leaves the date it was given alone', () => {
    const given = new Date('2026-12-23T18:00:00Z');
    startOfTodayUtc(given);
    expect(given.toISOString()).toBe('2026-12-23T18:00:00.000Z');
  });
});
