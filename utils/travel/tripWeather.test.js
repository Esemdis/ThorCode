import { describe, it, expect } from 'vitest';
import { changesForecast } from './tripWeather.js';

describe('changesForecast (THO-1320)', () => {
  const day = (s) => new Date(`${s}T00:00:00.000Z`);
  const before = { destination: 'Lisbon', start_date: day('2027-03-01'), end_date: day('2027-03-05') };

  it('is false when the same place and days are sent again', () => {
    expect(changesForecast(before, { name: 'New name', destination: 'Lisbon', start_date: day('2027-03-01'), end_date: day('2027-03-05') })).toBe(false);
  });

  it('is false for an edit that mentions neither', () => {
    expect(changesForecast(before, { notes: 'Bring a hat' })).toBe(false);
  });

  it.each([
    ['another place', { destination: 'Porto' }],
    ['no place any more', { destination: null }],
    ['another first day', { start_date: day('2027-03-02') }],
    ['another last day', { end_date: day('2027-03-06') }],
    ['no dates any more', { start_date: null, end_date: null }],
  ])('is true for %s', (_what, data) => {
    expect(changesForecast(before, data)).toBe(true);
  });
});
