import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { findBandByCanonicalName, loadBandMatcher } = require('./bandLookup.js');

const dbWith = (bands) => ({ band: { findMany: vi.fn(async () => bands), findFirst: vi.fn(async () => null) } });

describe('findBandByCanonicalName', () => {
  it('matches across capitalisation, accents and a country suffix', async () => {
    const db = dbWith([{ id: 1, name: 'Café Tacvba' }, { id: 2, name: 'Architects' }]);

    expect(await findBandByCanonicalName(db, 'CAFE tacvba')).toMatchObject({ id: 1 });
    expect(await findBandByCanonicalName(db, 'architects (UK)')).toMatchObject({ id: 2 });
  });

  it('answers null for a band that is not stored, and does not match a longer name', async () => {
    const db = dbWith([{ id: 1, name: 'Nothing More' }]);

    expect(await findBandByCanonicalName(db, 'Nothing')).toBeNull();
  });

  it('reads oldest first and takes the first of two duplicates', async () => {
    const db = dbWith([{ id: 4, name: 'Gojira' }, { id: 9, name: 'GOJIRA' }]);

    expect(await findBandByCanonicalName(db, 'gojira')).toMatchObject({ id: 4 });
    expect(db.band.findMany).toHaveBeenCalledWith(expect.objectContaining({ orderBy: { id: 'asc' } }));
  });

  it('looks a name with nothing to compare up exactly', async () => {
    const db = dbWith([]);
    db.band.findFirst.mockResolvedValue({ id: 7, name: '!!!' });

    expect(await findBandByCanonicalName(db, '!!!')).toMatchObject({ id: 7 });
    expect(db.band.findMany).not.toHaveBeenCalled();
  });
});

const dbWithBandsForMatcher = (bands) => ({ band: { findMany: vi.fn(async () => bands) } });

describe('loadBandMatcher', () => {
  it('matches across capitalisation, accents and a country suffix', async () => {
    const m = await loadBandMatcher(dbWithBandsForMatcher([{ id: 1, name: 'Café Tacvba' }, { id: 2, name: 'Architects' }]));

    expect(m.match('CAFE tacvba')).toMatchObject({ id: 1 });
    expect(m.match('architects (UK)')).toMatchObject({ id: 2 });
  });

  it('keeps the lowest id when two stored rows share a canonical name', async () => {
    const db = dbWithBandsForMatcher([{ id: 4, name: 'Gojira' }, { id: 9, name: 'GOJIRA' }]);
    const m = await loadBandMatcher(db);

    expect(m.match('gojira')).toMatchObject({ id: 4 });
    expect(db.band.findMany).toHaveBeenCalledWith(expect.objectContaining({ orderBy: { id: 'asc' } }));
  });

  it('answers null for a name with no letters or digits, and never matches two empty keys to each other', async () => {
    const m = await loadBandMatcher(dbWithBandsForMatcher([{ id: 1, name: '!!!' }]));

    expect(m.match('???')).toBeNull();
    expect(m.match('!!!')).toBeNull();
  });

  it('does not match a longer name', async () => {
    const m = await loadBandMatcher(dbWithBandsForMatcher([{ id: 1, name: 'Nothing More' }]));

    expect(m.match('Nothing')).toBeNull();
  });

  it('reads the band table once however many names are matched', async () => {
    const db = dbWithBandsForMatcher([{ id: 1, name: 'Gojira' }]);
    const m = await loadBandMatcher(db);
    ['Gojira', 'Nope', 'GOJIRA'].forEach((n) => m.match(n));

    expect(db.band.findMany).toHaveBeenCalledTimes(1);
  });

  it('passes extra select fields through and always returns id and name', async () => {
    const db = dbWithBandsForMatcher([{ id: 1, name: 'Gojira', ticketmaster_id: 'K1' }]);
    const m = await loadBandMatcher(db, { ticketmaster_id: true });

    expect(db.band.findMany).toHaveBeenCalledWith({
      select: { id: true, name: true, ticketmaster_id: true },
      orderBy: { id: 'asc' },
    });
    expect(m.bands).toHaveLength(1);
  });
});
