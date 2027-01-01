import { describe, it, expect } from 'vitest';
import { changesConcertWeather } from './concertWeather.js';

const before = { concert_date: new Date('2031-04-01T19:00:00Z'), latitude: '59.29', longitude: '18.08' };

describe('changesConcertWeather (THO-1408)', () => {
  it('keeps the weather when a start time is filled in for the same day', () => {
    const midnight = { ...before, concert_date: new Date('2031-04-01T00:00:00Z') };
    expect(changesConcertWeather(midnight, { concert_date: new Date('2031-04-01T19:30:00Z') })).toBe(false);
  });
  it('drops the weather when the day changes', () => {
    expect(changesConcertWeather(before, { concert_date: new Date('2031-04-02T19:00:00Z') })).toBe(true);
  });
  it('drops the weather when the position changes', () => {
    expect(changesConcertWeather(before, { latitude: '41.39', longitude: '2.19' })).toBe(true);
  });
  it('reads a position as a number, so 59.290 is the position 59.29', () => {
    expect(changesConcertWeather(before, { latitude: '59.290', longitude: 18.08 })).toBe(false);
  });
  it('keeps the weather for fields it does not depend on', () => {
    expect(changesConcertWeather(before, { venue: 'Other room', name: 'New name' })).toBe(false);
  });
  it('drops the weather of a show that had no position and gets one', () => {
    expect(changesConcertWeather({ ...before, latitude: null, longitude: null }, { latitude: '1', longitude: '2' })).toBe(true);
  });
});
