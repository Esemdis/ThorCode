import { describe, it, expect } from 'vitest';
import { changesForecast, forecastedFor } from './tripWeather.js';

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

describe('forecastedFor (THO-1324)', () => {
  const sent = { id: 1, destination: 'Lisbon', start_date: '2027-03-01T00:00:00.000Z', end_date: '2027-03-05T00:00:00.000Z' };
  const day = (s) => new Date(`${s}T00:00:00.000Z`);

  it('matches on the place and days weather-pending answered with', () => {
    expect(forecastedFor(sent)).toEqual({ where: { destination: 'Lisbon', start_date: day('2027-03-01'), end_date: day('2027-03-05') } });
  });

  it('takes a plain day too', () => {
    expect(forecastedFor({ ...sent, start_date: '2027-03-01', end_date: '2027-03-05' })).toEqual(forecastedFor(sent));
  });

  it('adds no condition for a sync that does not say', () => {
    expect(forecastedFor({ id: 1, weather_data: {} })).toEqual({ where: {} });
  });

  // Prisma reads undefined in a where as no filter, so half an answer must not pass for a whole one.
  it.each([
    ['no destination', { destination: undefined }],
    ['a null destination', { destination: null }],
    ['an object for a destination', { destination: { not: 'Lisbon' } }],
    ['no first day', { start_date: undefined }],
    ['a null last day', { end_date: null }],
    ['a day that does not exist', { start_date: '2027-02-30' }],
    ['a month that does not exist', { start_date: '2027-13-01' }],
    ['a time of day', { end_date: '2027-03-05T12:00:00.000Z' }],
    ['a number', { start_date: 1 }],
  ])('refuses %s', (_what, wrong) => {
    expect(forecastedFor({ ...sent, ...wrong })).toEqual({ error: expect.any(String) });
  });
});
