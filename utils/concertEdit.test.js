import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const { parseConcertDate, parseConcertEdit, retitleForVenue, VENUE_MAX_LENGTH } = createRequire(import.meta.url)('./concertEdit.js');

describe('parseConcertDate (THO-998)', () => {
  it('takes a day on its own as that day at midnight UTC for a show with no date yet', () => {
    expect(parseConcertDate('2026-08-14')?.toISOString()).toBe('2026-08-14T00:00:00.000Z');
  });

  it('moves a timed show to the new day and keeps its time of day', () => {
    const was = new Date('2026-08-12T19:30:00.000Z');
    expect(parseConcertDate('2026-08-14', was)?.toISOString()).toBe('2026-08-14T19:30:00.000Z');
  });

  it('stores a full timestamp as sent', () => {
    expect(parseConcertDate('2026-08-14T21:00:00Z', new Date('2026-08-12T19:30:00Z'))?.toISOString())
      .toBe('2026-08-14T21:00:00.000Z');
  });

  it('refuses what is not a real date, including a day that rolls over', () => {
    for (const bad of ['2026-02-31', '14/08/2026', 'tomorrow', '', null, 20260814, undefined]) {
      expect(parseConcertDate(bad)).toBeNull();
    }
  });
});

describe('parseConcertEdit (THO-998)', () => {
  const stored = { concert_date: new Date('2026-08-12T19:30:00Z') };

  it('reads a date, a venue and a position together', () => {
    const edit = parseConcertEdit({ concert_date: '2026-08-14', venue: '  Tavastia ', latitude: '60.1693', longitude: 24.9312 }, stored);
    expect(edit.error).toBeUndefined();
    expect(edit.changes.venue).toBe('Tavastia');
    expect(edit.changes.concert_date.toISOString()).toBe('2026-08-14T19:30:00.000Z');
    expect(edit.position).toEqual({ latitude: 60.1693, longitude: 24.9312 });
  });

  it('changes only what was sent', () => {
    expect(parseConcertEdit({ venue: 'Nalen' }, stored)).toEqual({ changes: { venue: 'Nalen' }, position: null });
    expect(parseConcertEdit({ latitude: 0, longitude: 0 }, stored)).toEqual({ changes: {}, position: { latitude: 0, longitude: 0 } });
  });

  it('refuses an empty body, and a body that is not an object', () => {
    for (const body of [{}, undefined, null, [], 'x', { name: 'ignored' }]) {
      expect(parseConcertEdit(body, stored).error).toMatch(/at least one/);
    }
  });

  it('wants latitude and longitude together', () => {
    expect(parseConcertEdit({ latitude: 60 }, stored).error).toMatch(/go together/);
    expect(parseConcertEdit({ longitude: 24 }, stored).error).toMatch(/go together/);
  });

  it('refuses positions that are not numbers or are off the globe', () => {
    for (const [latitude, longitude] of [['north', 24], [60, null], [60, ''], [91, 0], [-91, 0], [0, 181], [0, -181], [NaN, 0], [Infinity, 0]]) {
      expect(parseConcertEdit({ latitude, longitude }, stored).error).toBeTruthy();
    }
  });

  it('refuses an empty, blank or over-long venue', () => {
    expect(parseConcertEdit({ venue: '   ' }, stored).error).toMatch(/non-empty/);
    expect(parseConcertEdit({ venue: 5 }, stored).error).toMatch(/non-empty/);
    expect(parseConcertEdit({ venue: 'x'.repeat(VENUE_MAX_LENGTH + 1) }, stored).error).toMatch(/longer than/);
    expect(parseConcertEdit({ venue: 'x'.repeat(VENUE_MAX_LENGTH) }, stored).error).toBeUndefined();
  });

  it('refuses a bad date without applying the rest', () => {
    expect(parseConcertEdit({ concert_date: '2026-13-01', venue: 'Nalen' }, stored).error).toMatch(/concert_date/);
  });
});

describe('retitleForVenue', () => {
  const retitleStored = { name: 'Northlane @ Fållan', venue: 'Fållan', city: 'Stockholm' };

  it('rewrites a "Band @ Venue" title that named the old venue', () => {
    expect(retitleForVenue(retitleStored, 'Slaktkyrkan')).toBe('Northlane @ Slaktkyrkan');
  });

  it('rewrites a "Band at Venue" title and keeps its wording', () => {
    expect(retitleForVenue({ ...retitleStored, name: 'Northlane at Fållan' }, 'Slaktkyrkan')).toBe('Northlane at Slaktkyrkan');
  });

  it('leaves a real event name alone', () => {
    expect(retitleForVenue({ ...retitleStored, name: 'Northlane Spring Tour' }, 'Slaktkyrkan')).toBeNull();
  });

  it('leaves a title whose "@" was not the old venue alone', () => {
    expect(retitleForVenue({ ...retitleStored, name: 'Northlane @ Annan Scen' }, 'Slaktkyrkan')).toBeNull();
  });

  it('leaves the name alone when the venue is unchanged', () => {
    expect(retitleForVenue(retitleStored, 'Fållan')).toBeNull();
  });
});
