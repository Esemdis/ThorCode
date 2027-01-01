import { describe, it, expect, vi, beforeEach, beforeAll, afterAll, afterEach } from 'vitest';
import request from 'supertest';
import { mkdtemp, mkdir, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { buildApp, authHeader, installFakePrisma, routeManifest } from '../../test/routeApp.js';

// Seeded before the router is imported — see installFakePrisma for why this
// is a global rather than a vi.mock.
const prisma = installFakePrisma({
  band: { findMany: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
  concert: {
    findMany: vi.fn(), count: vi.fn(), findUnique: vi.fn(), delete: vi.fn(), deleteMany: vi.fn(),
    create: vi.fn(), update: vi.fn(), updateMany: vi.fn(),
  },
  city: { upsert: vi.fn(), update: vi.fn(), findMany: vi.fn(async () => []) },
  venue: { update: vi.fn() },
  wishlist: { findUnique: vi.fn(), findFirst: vi.fn() },
  oAuth: { findMany: vi.fn(async () => []) },
  wishlistBandReference: { findMany: vi.fn(), create: vi.fn(), findUnique: vi.fn(), deleteMany: vi.fn() },
  concertBandReference: { findMany: vi.fn(), deleteMany: vi.fn(), createMany: vi.fn() },
  concertAttendance: { findMany: vi.fn(), deleteMany: vi.fn() },
  concertMedia: { findMany: vi.fn(), deleteMany: vi.fn() },
  // Nobody follows anything unless a test says so.
  concertFollow: { findMany: vi.fn(async () => []), updateMany: vi.fn(async () => ({ count: 0 })) },
  // /bands answers with raw SQL rather than the query builder.
  $queryRaw: vi.fn(async () => []),
  // /bulk's per-concert savepoints. Recorded as the statement text, so a test
  // can read the order they ran in.
  $executeRaw: vi.fn(async (strings) => { prisma.statements.push(strings.join('?')); return 0; }),
  statements: [],
  // The array form ($transaction([...])) resolves an already-built list of
  // query promises; the interactive form ($transaction(async tx => ...)) runs
  // its callback against the fake client itself, same as the real client runs
  // it against a scoped one.
  $transaction: vi.fn(async (arg) => (typeof arg === 'function' ? arg(prisma) : Promise.all(arg))),
});

const { default: router } = await import('./bands.js');
const app = buildApp(router);

// The upcoming-bands memo is module state in the route; without clearing it the
// first test to hit /upcoming/bands would answer for every later one.
const { upcomingBandsMemo: tho381UpcomingBandsMemo } = createRequire(import.meta.url)('./bands/search.js');
beforeEach(() => { vi.clearAllMocks(); tho381UpcomingBandsMemo.clear(); });

describe('GET /bands/search', () => {
  it('answers a one-character query with an empty list, without touching the database', async () => {
    const res = await request(app).get('/bands/search').set(...authHeader()).query({ q: 'a' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
    expect(prisma.band.findMany).not.toHaveBeenCalled();
  });

  it('puts prefix matches above the rest', async () => {
    prisma.band.findMany.mockResolvedValue([
      { id: 2, name: 'Bring Me The Horizon' },
      { id: 1, name: 'Horizon' },
    ]);
    const res = await request(app).get('/bands/search').set(...authHeader()).query({ q: 'hori' });
    expect(res.status).toBe(200);
    expect(res.body.map((b) => b.name)).toEqual(['Horizon', 'Bring Me The Horizon']);
  });
});

describe('POST /bands', () => {
  // Only the paths that answer before the MusicBrainz lookup are covered here.
  // The lookup itself is unit-tested in utils/bandSourceUrls.test.js with an
  // injected client: vi.mock does not reach a CommonJS `require`, so a route
  // test that got as far as findSourceUrls would make a real network call.
  it('refuses a request with no name rather than creating an unnamed band', async () => {
    const res = await request(app).post('/bands').set(...authHeader()).send({});

    expect(res.status).toBe(400);
    expect(prisma.band.create).not.toHaveBeenCalled();
  });

  it('reports an existing band as a conflict without looking anything up', async () => {
    // The name is the unique key, so this is the ordinary "already added" case
    // rather than an error — and it must not spend a MusicBrainz call on a band
    // whose urls were resolved when it was first added.
    prisma.band.findMany.mockResolvedValue([{ id: 5, name: 'Architects' }]);

    const res = await request(app).post('/bands').set(...authHeader()).send({ name: 'Architects' });

    expect(res.status).toBe(409);
    expect(prisma.band.create).not.toHaveBeenCalled();
  });

  it('names the band it is stored as when MusicBrainz says the two are one artist', async () => {
    // The router's own copy of band creation: CommonJS, loaded through Node's
    // require, which an ESM import does not share.
    const bandCreate = createRequire(import.meta.url)('../../utils/bandCreate.js');
    vi.spyOn(bandCreate, 'createBand').mockRejectedValue(new bandCreate.BandExistsError({ id: 4, name: 'Architects' }));

    const res = await request(app).post('/bands').set(...authHeader()).send({ name: 'Architects (UK)' });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'Band already exists as "Architects".', band: { id: 4, name: 'Architects' } });
  });

  it('trims the name before deciding whether the band already exists', async () => {
    prisma.band.findMany.mockResolvedValue([{ id: 5, name: 'Architects' }]);

    const res = await request(app).post('/bands').set(...authHeader()).send({ name: '  Architects  ' });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('Band already exists.');
  });

  it('refuses a name that is only whitespace', async () => {
    // notEmpty() passed "   ", the handler trimmed it to "", and a band with
    // no name went into the table every account reads.
    const res = await request(app).post('/bands').set(...authHeader()).send({ name: '   ' });

    expect(res.status).toBe(400);
    expect(prisma.band.findUnique).not.toHaveBeenCalled();
    expect(prisma.band.create).not.toHaveBeenCalled();
  });
});

describe('POST /bands/quick-add', () => {
  const MBID = '65f4f0c5-ef9e-490c-aee3-909e7ae6b2ab';

  beforeEach(() => {
    prisma.band.findFirst = vi.fn(async () => null);
    prisma.band.findMany = vi.fn(async () => []);
    prisma.band.create = vi.fn(async ({ data }) => ({ id: 50, name: data.name }));
    prisma.concert.findMany.mockResolvedValue([]);
  });

  it('uses the band already stored under that name when its MBID is not on file', async () => {
    // Looked up by MBID alone, this missed, and creating the band again hit
    // the unique name as a 500.
    prisma.band.findMany = vi.fn(async () => [{ id: 92, name: 'Gojira' }]);

    const res = await request(app).post('/bands/quick-add').set(...authHeader()).send({ name: 'Gojira', mbid: MBID });

    expect(res.status).toBe(201);
    expect(res.body.band).toEqual({ id: 92, name: 'Gojira' });
    expect(prisma.band.create).not.toHaveBeenCalled();
  });

  it('takes the band someone else created a moment ago', async () => {
    let created = false;
    prisma.band.findMany = vi.fn(async () => (created ? [{ id: 93, name: 'Gojira' }] : []));
    prisma.band.create = vi.fn(async () => { created = true; throw Object.assign(new Error('unique'), { code: 'P2002' }); });

    const res = await request(app).post('/bands/quick-add').set(...authHeader()).send({ name: 'Gojira' });

    expect(res.status).toBe(201);
    expect(res.body.band.id).toBe(93);
  });

  it('uses the band stored under other capitalisation instead of creating a second', async () => {
    prisma.band.findMany = vi.fn(async () => [{ id: 92, name: 'Gojira' }]);

    const res = await request(app).post('/bands/quick-add').set(...authHeader()).send({ name: 'gojira' });

    expect(res.status).toBe(201);
    expect(res.body.band).toEqual({ id: 92, name: 'Gojira' });
    expect(prisma.band.create).not.toHaveBeenCalled();
  });

  it('refuses an MBID that is not one', async () => {
    const res = await request(app).post('/bands/quick-add').set(...authHeader()).send({ name: 'Gojira', mbid: '../../x' });

    expect(res.status).toBe(400);
    expect(prisma.band.create).not.toHaveBeenCalled();
  });

  // Band.MBID is unique and shared by every account. quick-add stored the
  // client's MBID as sent, so one account could pin Gojira's MBID to a name of
  // its choosing and the real Gojira was refused or resolved to that row for
  // everyone (THO-758). Stubbed on the router's own copy of the module: an
  // unstubbed create-with-mbid would ask the real MusicBrainz.
  const tho758Verifier = () => vi.spyOn(
    createRequire(import.meta.url)('../../utils/bandSourceUrls.js'),
    'verifyClaimedMbid',
  );

  it("refuses to store a real band's MBID under an unrelated name", async () => {
    const verify = tho758Verifier().mockResolvedValue(null);

    const res = await request(app).post('/bands/quick-add').set(...authHeader())
      .send({ name: 'Not Gojira At All', mbid: MBID });

    expect(res.status).toBe(201);
    expect(verify).toHaveBeenCalledWith('Not Gojira At All', MBID);
    expect(prisma.band.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ name: 'Not Gojira At All', MBID: null }),
    }));
  });

  it('stores the MBID when MusicBrainz names the same artist', async () => {
    tho758Verifier().mockResolvedValue(MBID);

    const res = await request(app).post('/bands/quick-add').set(...authHeader()).send({ name: 'Gojira', mbid: MBID });

    expect(res.status).toBe(201);
    expect(res.body.band).toEqual({ id: 50, name: 'Gojira' });
    expect(prisma.band.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ name: 'Gojira', MBID }),
    }));
  });

  it('still adds the band, without an MBID, when MusicBrainz cannot be reached', async () => {
    // verifyClaimedMbid answers null for an outage rather than throwing; the
    // band goes in without an MBID and from-setlist can fill it in later.
    tho758Verifier().mockResolvedValue(null);
    prisma.wishlist.findFirst = vi.fn(async () => ({ id: 3 }));
    prisma.wishlistBandReference.upsert = vi.fn(async () => ({}));

    const res = await request(app).post('/bands/quick-add').set(...authHeader())
      .send({ name: 'Gojira', mbid: MBID, wishlistId: 3 });

    expect(res.status).toBe(201);
    expect(prisma.band.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ MBID: null }),
    }));
    expect(prisma.wishlistBandReference.upsert).toHaveBeenCalled();
  });

  it('does not ask MusicBrainz about a band that is already stored', async () => {
    const verify = tho758Verifier().mockResolvedValue(MBID);
    prisma.band.findFirst = vi.fn(async () => ({ id: 92, name: 'Gojira' }));

    const byMbid = await request(app).post('/bands/quick-add').set(...authHeader()).send({ name: 'Gojira', mbid: MBID });
    prisma.band.findFirst = vi.fn(async () => null);
    prisma.band.findMany = vi.fn(async () => [{ id: 92, name: 'Gojira' }]);
    const byName = await request(app).post('/bands/quick-add').set(...authHeader()).send({ name: 'Gojira', mbid: MBID });

    expect(byMbid.body.band.id).toBe(92);
    expect(byName.body.band.id).toBe(92);
    expect(verify).not.toHaveBeenCalled();
    expect(prisma.band.create).not.toHaveBeenCalled();
  });

  it('does not ask MusicBrainz when no MBID was sent', async () => {
    const verify = tho758Verifier().mockResolvedValue(MBID);

    const res = await request(app).post('/bands/quick-add').set(...authHeader()).send({ name: 'Gojira' });

    expect(res.status).toBe(201);
    expect(verify).not.toHaveBeenCalled();
    expect(prisma.band.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ MBID: null }),
    }));
  });

  it('refuses a band name of 100k characters', async () => {
    // Band.name is unbounded and /bulk loads every name, so a 10 MB body
    // limit was the only ceiling on what one request could store.
    const res = await request(app).post('/bands/quick-add').set(...authHeader()).send({ name: 'a'.repeat(100000) });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('name must be at most 200 characters');
    expect(prisma.band.findMany).not.toHaveBeenCalled();
    expect(prisma.band.create).not.toHaveBeenCalled();
  });

  it('turns away a SYSTEM token', async () => {
    // Same roles as POST /bands: the sync service has no business adding bands.
    const res = await request(app).post('/bands/quick-add').set(...authHeader({ role: 'SYSTEM' })).send({ name: 'Gojira' });

    expect(res.status).toBe(403);
    expect(prisma.band.create).not.toHaveBeenCalled();
  });

  it('rate-limits a burst of quick-adds from one account without stopping anyone else', async () => {
    // Every new band also scans every future concert to back-link it, so an
    // unmetered loop cost the database as well as filling the shared table.
    // Its own account id: the limiter's count is module state for this file.
    const tho758QuickAddMax = 30;
    const add = (user) => request(app).post('/bands/quick-add').set(...authHeader({ id: user })).send({ name: 'Gojira' });

    for (let i = 0; i < tho758QuickAddMax; i++) {
      // eslint-disable-next-line no-await-in-loop
      expect((await add('tho758-burst')).status).toBe(201);
    }

    expect((await add('tho758-burst')).status).toBe(429);
    expect((await add('tho758-someone-else')).status).toBe(201);
  });
});

describe('GET /bands/search input', () => {
  it('clamps a limit that is not a number instead of passing NaN to Prisma', async () => {
    prisma.band.findMany.mockResolvedValue([]);

    const res = await request(app).get('/bands/search').set(...authHeader()).query({ q: 'gojira', limit: 'abc' });

    expect(res.status).toBe(200);
    expect(prisma.band.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 10 }));
  });

  it('caps a large limit', async () => {
    prisma.band.findMany.mockResolvedValue([]);

    await request(app).get('/bands/search').set(...authHeader()).query({ q: 'gojira', limit: '100000' });

    expect(prisma.band.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 50 }));
  });

  it('answers an empty list for a repeated q rather than throwing on it', async () => {
    const res = await request(app).get('/bands/search?q=ab&q=cd').set(...authHeader());

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });
});

describe('GET /setlist-lookup', () => {
  it('refuses an id that would steer the request elsewhere on setlist.fm', async () => {
    // The id went into the URL path unescaped, with the server's API key on
    // the request.
    for (const id of ['../artist/65f4f0c5-ef9e-490c-aee3-909e7ae6b2ab/setlists', '63de4613?p=2']) {
      const res = await request(app).get('/setlist-lookup').query({ id }).set(...authHeader());
      expect(res.status).toBe(400);
    }
  });
});

describe('POST /bulk', () => {
  // Every concert runs inside one interactive transaction, and a failing
  // statement in Postgres aborts the transaction rather than just itself. The
  // loop caught each concert's error and carried on — so after one bad row
  // every later statement was refused, the COMMIT silently became a ROLLBACK,
  // and the response still said "inserted N". Reproduced against Postgres with
  // one band listed twice on one concert: inserted 1 reported, 0 rows saved.
  const system = { id: 'scraper', role: 'SYSTEM' };
  const concert = (venue, bands = [{ band_id: 1 }]) => ({
    country: 'SE', city: 'Stockholm', venue, concert_date: '2027-05-01T19:00:00Z', bands,
  });

  beforeEach(() => {
    prisma.statements.length = 0;
    prisma.band.findMany.mockResolvedValue([{ id: 1, name: 'Gojira' }]);
    prisma.concert.findMany.mockResolvedValue([]);
    prisma.city.upsert.mockResolvedValue({ id: 7 });
    // utils/venueMatch.js's INSERT ... RETURNING id.
    prisma.$queryRaw.mockResolvedValue([{ id: 31 }]);
    let nextId = 100;
    prisma.concert.create.mockImplementation(async ({ data }) => ({ id: nextId++, ...data }));
    prisma.concertBandReference.createMany.mockResolvedValue({ count: 1 });
  });

  describe('the city a show is in', () => {
    const placed = (over = {}) => ({
      ...concert('Annexet'), latitude: '59.2937', longitude: '18.0810', ...over,
    });

    it('fills in coordinates a stored city has none of', async () => {
      prisma.city.upsert.mockResolvedValue({ id: 7, latitude: null, longitude: null });

      const res = await request(app)
        .post('/bulk').set(...authHeader(system)).send({ concerts: [placed()] });

      expect(res.status).toBe(200);
      expect(prisma.city.update).toHaveBeenCalledWith({
        where: { id: 7 }, data: { latitude: 59.2937, longitude: 18.0810 },
      });
    });

    it('leaves a city that already has a point where it is', async () => {
      // Every ingest used to write the scraped venue's position onto the city,
      // so two rooms across town kept moving it between them.
      prisma.city.upsert.mockResolvedValue({ id: 7, latitude: 59.3293, longitude: 18.0686 });

      const res = await request(app)
        .post('/bulk').set(...authHeader(system)).send({ concerts: [placed()] });

      expect(res.status).toBe(200);
      expect(prisma.city.update).not.toHaveBeenCalled();
      expect(prisma.city.upsert.mock.calls[0][0].update).toEqual({});
    });

    it('files a show under the stored city it sits in, by that city\'s name', async () => {
      // Each spelling used to become its own City, and a watch on Stockholm
      // never saw a show filed under Johanneshov.
      prisma.city.findMany.mockResolvedValue([
        { id: 7, name: 'Stockholm', country: 'SE', latitude: 59.3293, longitude: 18.0686 },
      ]);
      prisma.city.upsert.mockResolvedValue({ id: 7, latitude: 59.3293, longitude: 18.0686 });

      const res = await request(app)
        .post('/bulk').set(...authHeader(system)).send({ concerts: [placed({ city: 'Johanneshov' })] });

      expect(res.status).toBe(200);
      expect(prisma.city.upsert.mock.calls[0][0].where).toEqual({ name_country: { name: 'Stockholm', country: 'SE' } });
      expect(prisma.concert.create.mock.calls[0][0].data).toMatchObject({ city: 'Stockholm', city_id: 7, venue_id: 31 });
      expect(res.body.details.insertedConcerts[0].city).toBe('Stockholm');
      // The Venue is filed under the City the show went to, at the show's position.
      expect(prisma.$queryRaw.mock.calls[0].slice(1)).toEqual(['Annexet', 'Annexet', 7, 59.2937, 18.081]);
    });
  });

  it('gives each concert a savepoint, and rolls back only the one that failed', async () => {
    prisma.concert.create
      .mockImplementationOnce(async ({ data }) => ({ id: 100, ...data }))
      .mockImplementationOnce(async () => { throw Object.assign(new Error('unique violation'), { code: 'P2002' }); })
      .mockImplementationOnce(async ({ data }) => ({ id: 102, ...data }));
    // Nights apart: one band in one city on one night is one show, and since
    // the batch's inserts are candidates for its later shows (THO-968) the
    // third would now be a duplicate of the first.
    const night = (venue, day) => ({ ...concert(venue), concert_date: `2027-05-0${day}T19:00:00Z` });

    const res = await request(app)
      .post('/bulk')
      .set(...authHeader(system))
      .send({ concerts: [night('Fållan', 1), night('Nalen', 3), night('Kollektivet', 5)] });

    expect(res.status).toBe(200);
    expect(res.body.inserted).toBe(2);
    expect(res.body.errors).toBe(1);
    expect(res.body.details.errors).toEqual([{ index: 1, message: 'unique violation' }]);
    expect(res.body.details.insertedConcerts.map((c) => c.venue)).toEqual(['Fållan', 'Kollektivet']);
    expect(prisma.statements).toEqual([
      // The batch-wide lock comes first (THO-968).
      "SET LOCAL lock_timeout = '45s'", 'SELECT pg_advisory_xact_lock(?::bigint)',
      'SAVEPOINT bulk_concert', 'RELEASE SAVEPOINT bulk_concert',
      'SAVEPOINT bulk_concert', 'ROLLBACK TO SAVEPOINT bulk_concert', 'RELEASE SAVEPOINT bulk_concert',
      'SAVEPOINT bulk_concert', 'RELEASE SAVEPOINT bulk_concert',
    ]);
  });

  it('does not report a concert whose later statement failed', async () => {
    // The concert row went in; linking its bands did not. Rolled back, so it
    // must not be listed as inserted either.
    prisma.concertBandReference.createMany.mockRejectedValueOnce(new Error('link failed'));

    const res = await request(app)
      .post('/bulk')
      .set(...authHeader(system))
      .send({ concerts: [concert('Fållan')] });

    expect(res.body.inserted).toBe(0);
    expect(res.body.details.insertedConcerts).toEqual([]);
    expect(prisma.statements).toContain('ROLLBACK TO SAVEPOINT bulk_concert');
  });

  describe('a show it already has, by event id', () => {
    // A postponed or moved show keeps its event id, and kept its old date and
    // venue here: only prices, sale state and sold-out were ever updated, and
    // reconcile matches it by event id and looks no further.
    const stored = (over = {}) => ({
      id: 55, event_id: 'bit_1', name: 'Gojira', venue: 'Annexet', city: 'Stockholm', country: 'SE', city_id: 7,
      concert_date: new Date('2030-05-01T19:00:00Z'), latitude: '59.2936', longitude: '18.0836',
      sold_out: false, _count: { bands: 1 }, ...over,
    });
    const again = (over = {}) => ({ ...concert('Annexet'), event_id: 'bit_1', ...over });
    const ingest = async (incoming) => request(app).post('/bulk').set(...authHeader(system)).send({ concerts: [incoming] });
    const written = () => prisma.concert.update.mock.calls.map(([{ data }]) => data);

    beforeEach(() => {
      prisma.concertBandReference.findMany.mockResolvedValue([{ band: 1 }]);
      prisma.concert.update.mockResolvedValue({});
    });

    it('moves a show still to come to its new date', async () => {
      prisma.concert.findUnique.mockResolvedValue(stored());

      const res = await ingest(again({ concert_date: '2030-09-12T19:00:00Z' }));

      expect(res.body.updated).toBe(1);
      expect(written()[0].concert_date).toEqual(new Date('2030-09-12T19:00:00Z'));
    });

    // Source says how concert_date is read: Songkick stores a true instant,
    // Bandsintown the venue's wall clock with a Z. A date that moves without
    // its source is read the wrong way by the calendar feed and /nearby.
    it('brings the source and link along with a new date, so the time is read the way that source writes it (THO-1317)', async () => {
      const { concertToIcs } = createRequire(import.meta.url)('../../utils/ics.js');
      const row = stored({ event_id: 'sk_1', source: 'bandsintown', url: 'https://bandsintown.example/e/1' });
      prisma.concert.findUnique.mockResolvedValue(row);

      await ingest(again({
        event_id: 'sk_1', source: 'songkick', url: 'https://songkick.example/c/1', concert_date: '2030-09-12T17:00:00Z',
      }));

      expect(written()[0]).toMatchObject({
        concert_date: new Date('2030-09-12T17:00:00Z'), source: 'songkick', url: 'https://songkick.example/c/1',
      });
      expect(concertToIcs({ ...row, ...written()[0] })).toContain('DTSTART:20300912T170000Z');
    });

    it('does the same for a Bandsintown listing whose row was marked Songkick (THO-1317)', async () => {
      prisma.concert.findUnique.mockResolvedValue(stored({ event_id: 'bit_1', source: 'songkick' }));

      await ingest(again({ source: 'bandsintown', concert_date: '2030-09-12T19:00:00Z' }));

      expect(written()[0]).toMatchObject({ concert_date: new Date('2030-09-12T19:00:00Z'), source: 'bandsintown' });
    });

    it('keeps the source and link it has when the listing that moved the show names neither (THO-1317)', async () => {
      prisma.concert.findUnique.mockResolvedValue(stored({ source: 'bandsintown', url: 'https://bandsintown.example/e/1' }));

      await ingest(again({ source: undefined, url: undefined, concert_date: '2030-09-12T19:00:00Z' }));

      expect(written()[0].concert_date).toEqual(new Date('2030-09-12T19:00:00Z'));
      expect(written()[0]).not.toHaveProperty('source');
      expect(written()[0]).not.toHaveProperty('url');
    });

    it('leaves the source alone when only the venue moved (THO-1317)', async () => {
      prisma.concert.findUnique.mockResolvedValue(stored({ source: 'bandsintown', url: 'https://bandsintown.example/e/1' }));

      await ingest(again({
        source: 'songkick', url: 'https://songkick.example/c/1', concert_date: '2030-05-01T19:00:00Z', venue: 'Cirkus', latitude: '59.3247', longitude: '18.0991',
      }));

      expect(written()[0]).toMatchObject({ venue: 'Cirkus' });
      expect(written()[0]).not.toHaveProperty('source');
      expect(written()[0]).not.toHaveProperty('url');
    });

    it('takes a new title along with a new venue when the old one named the room it left (THO-1361)', async () => {
      const toCirkus = { concert_date: '2030-05-01T19:00:00Z', venue: 'Cirkus', latitude: '59.3247', longitude: '18.0991' };
      const nameAfter = async (was, now, move = toCirkus) => {
        prisma.concert.update.mockClear();
        prisma.concert.findUnique.mockResolvedValue(stored({ name: was }));
        await ingest(again({ ...move, name: now }));
        return written()[0]?.name;
      };

      expect(await nameAfter('Gojira @ Annexet', 'Gojira @ Cirkus')).toBe('Gojira @ Cirkus');
      // An event keeps its name wherever it is held, and a listing with no
      // title never clears one.
      expect(await nameAfter('Metal Night', 'Gojira @ Cirkus')).toBeUndefined();
      expect(await nameAfter('Gojira @ Annexet', null)).toBeUndefined();
      // Another day in the same room is still in the room it is named for.
      expect(await nameAfter('Gojira @ Annexet', 'Gojira @ Globen Annexet', { concert_date: '2030-05-02T19:00:00Z' })).toBeUndefined();
    });

    it('takes the new city along when the venue moves to another one (THO-1319)', async () => {
      prisma.concert.findUnique.mockResolvedValue(stored());
      prisma.city.findMany.mockResolvedValue([]);
      prisma.city.upsert.mockResolvedValue({ id: 9, latitude: 57.7089, longitude: 11.9746 });

      await ingest(again({ city: 'Göteborg', venue: 'Pustervik', latitude: '57.6990', longitude: '11.9520', reachable: 'false' }));

      expect(written()[0]).toMatchObject({ venue: 'Pustervik', city: 'Göteborg', country: 'SE', city_id: 9, reachable: 'false' });
      // The new Venue row is filed under the new city.
      expect(prisma.$queryRaw.mock.calls.at(-1)[3]).toBe(9);
    });

    it('names the new place in the sold-out notice of a show moved abroad, as the stored city spells it (THO-1319)', async () => {
      prisma.concert.findUnique.mockResolvedValue(stored({ reachable: 'true' }));
      const copenhagen = { id: 12, name: 'Copenhagen', country: 'DK', latitude: 55.6761, longitude: 12.5683 };
      prisma.city.findMany.mockResolvedValue([copenhagen]);
      prisma.city.upsert.mockResolvedValue(copenhagen);

      const res = await ingest(again({
        city: 'København', country: 'DK', venue: 'Vega', latitude: '55.6683', longitude: '12.5440', sold_out: true, reachable: undefined,
      }));

      // The old city's reachable does not follow the show.
      expect(written()[0]).toMatchObject({ city: 'Copenhagen', country: 'DK', city_id: 12, reachable: null });
      expect(res.body.newlySoldOut).toMatchObject([{ concertId: 55, city: 'Copenhagen', country: 'DK' }]);
    });

    it('leaves the city alone when the new venue is in the same one (THO-1319)', async () => {
      prisma.concert.findUnique.mockResolvedValue(stored());

      await ingest(again({ venue: 'Cirkus', latitude: '59.3247', longitude: '18.0991' }));

      expect(written()[0]).toMatchObject({ venue: 'Cirkus' });
      expect(written()[0]).not.toHaveProperty('city');
      expect(written()[0]).not.toHaveProperty('city_id');
    });

    it('takes a start time for the same day, and keeps one it has over a bare date', async () => {
      prisma.concert.findUnique.mockResolvedValue(stored({ concert_date: new Date('2030-05-01T00:00:00Z') }));
      await ingest(again({ concert_date: '2030-05-01T19:30:00Z' }));
      expect(written()[0].concert_date).toEqual(new Date('2030-05-01T19:30:00Z'));

      prisma.concert.update.mockClear();
      prisma.concert.findUnique.mockResolvedValue(stored());
      await ingest(again({ concert_date: '2030-05-01T00:00:00Z' }));
      expect(written().every((data) => !('concert_date' in data))).toBe(true);
    });

    it('never moves a night already been to, nor a show into the past', async () => {
      prisma.concert.findUnique.mockResolvedValue(stored({ concert_date: new Date('2020-05-01T19:00:00Z') }));
      await ingest(again({ concert_date: '2030-09-12T19:00:00Z', venue: 'Avicii Arena', latitude: '59.2936', longitude: '18.0836' }));
      expect(written().every((data) => !('concert_date' in data) && !('venue' in data))).toBe(true);

      prisma.concert.findUnique.mockResolvedValue(stored());
      await ingest(again({ concert_date: '2021-09-12T19:00:00Z' }));
      expect(written().every((data) => !('concert_date' in data))).toBe(true);
    });

    it('moves a show to a new venue across town, with its position', async () => {
      prisma.concert.findUnique.mockResolvedValue(stored());

      await ingest(again({ venue: 'Cirkus', latitude: '59.3247', longitude: '18.0991' }));

      expect(written()[0]).toMatchObject({ venue: 'Cirkus', latitude: '59.3247', longitude: '18.0991', venue_id: 31 });
      expect(prisma.$queryRaw.mock.calls[0].slice(1)).toEqual(['Cirkus', 'Cirkus', 7, 59.3247, 18.0991]);
    });

    it('still hands a show back as newly sold out, and writes no activity entry (THO-1143)', async () => {
      prisma.concert.findUnique.mockResolvedValue(stored());
      prisma.concertBandReference.findMany.mockResolvedValueOnce([{ band: 1 }]);

      const res = await ingest(again({ sold_out: true }));

      expect(res.body.newlySoldOut).toHaveLength(1);
      // Only the lineup's own read: nothing looks up the wishlists to tell.
      expect(prisma.concertBandReference.findMany).toHaveBeenCalledTimes(1);
    });

    it('hands back a show still owed its notification, so the scraper can send it again', async () => {
      // The scraper used to announce only what it had just inserted, so a
      // notification that failed to go out was never tried again.
      const sameNight = { concert_date: '2030-05-01T19:00:00Z' };
      prisma.concert.findUnique.mockResolvedValue(stored({ notify_pending: true }));
      const unchanged = await ingest(again(sameNight));
      const repriced = await ingest(again({ ...sameNight, price_min: 450 }));
      prisma.concert.findUnique.mockResolvedValue(stored());
      const settled = await ingest(again(sameNight));

      expect(unchanged.body.details.duplicateConcerts[0].notifyPending).toBe(true);
      expect(repriced.body.details.updatedConcerts[0].notifyPending).toBe(true);
      expect(settled.body.details.duplicateConcerts[0]).not.toHaveProperty('notifyPending');
    });

    it('keeps its venue for another name at the same place, or one with no position', async () => {
      // Bandsintown files a festival's acts under the grounds and under each
      // stage. The same spot under another name is not a move.
      prisma.concert.findUnique.mockResolvedValue(stored());
      await ingest(again({ venue: 'Annexet Main Stage', latitude: '59.2937', longitude: '18.0837' }));
      await ingest(again({ venue: 'Somewhere Else' }));

      expect(written().every((data) => !('venue' in data))).toBe(true);
    });
  });

  it('flags what it inserts as owed a notification only when the sync will send one', async () => {
    // A manual sync or a single band's stays quiet. Flagged anyway, its shows
    // would be announced by the next scheduled sync instead.
    await request(app).post('/bulk').set(...authHeader(system)).send({ concerts: [concert('Fållan')], notify: true });
    await request(app).post('/bulk').set(...authHeader(system)).send({ concerts: [concert('Nalen')] });
    await request(app).post('/bulk').set(...authHeader(system)).send({ concerts: [concert('Kollektivet')], notify: 'yes' });

    expect(prisma.concert.create.mock.calls.map(([{ data }]) => data.notify_pending)).toEqual([true, false, false]);
  });

  it('links a band listed twice once, rather than tripping the unique key', async () => {
    const res = await request(app)
      .post('/bulk')
      .set(...authHeader(system))
      .send({ concerts: [concert('Fållan', [{ band_id: 1 }, { band_id: 1 }])] });

    expect(res.body.inserted).toBe(1);
    expect(prisma.concertBandReference.createMany).toHaveBeenCalledWith({
      data: [{ concert: 100, band: 1, notify_pending: false }],
      skipDuplicates: true,
    });
  });

  it('flags the acts on a show it inserts only when the sync will announce them', async () => {
    await request(app).post('/bulk').set(...authHeader(system)).send({ concerts: [concert('Fållan')], notify: true });
    await request(app).post('/bulk').set(...authHeader(system)).send({ concerts: [concert('Nalen')] });

    expect(prisma.concertBandReference.createMany.mock.calls.map(([{ data }]) => data[0].notify_pending))
      .toEqual([true, false]);
  });

  describe('an act joining a show it already has', () => {
    // A festival is one row its acts join one scrape at a time. Each act after
    // the first came back as a duplicate, which the scraper never announces,
    // so a festival watch heard of the first act and none of the rest.
    beforeEach(() => {
      prisma.concert.update.mockResolvedValue({});
      prisma.concertBandReference.findMany.mockResolvedValue([]);
      // Bands now resolve from the snapshot alone (THO-968), so the joining
      // act has to be in it.
      prisma.band.findMany.mockResolvedValue([{ id: 1, name: 'Opeth' }, { id: 2, name: 'Gojira' }]);
    });

    it('by event id: flags the act and the show, and hands the show back as owed', async () => {
      prisma.concert.findUnique.mockResolvedValue({
        id: 55, event_id: 'sk_1', name: 'Copenhell 2027', venue: 'Refshaleøen', city: 'Copenhagen', country: 'DK',
        concert_date: new Date('2027-06-17T00:00:00Z'), sold_out: false, notify_pending: false, _count: { bands: 1 },
      });
      const incoming = {
        ...concert('Refshaleøen', [{ band_id: 2 }]), city: 'Copenhagen', country: 'DK',
        concert_date: '2027-06-17T00:00:00Z', event_id: 'sk_1', name: 'Copenhell 2027',
      };

      const res = await request(app).post('/bulk').set(...authHeader(system)).send({ concerts: [incoming], notify: true });

      expect(prisma.concertBandReference.createMany).toHaveBeenCalledWith({
        data: [{ concert: 55, band: 2, notify_pending: true }], skipDuplicates: true,
      });
      expect(prisma.concert.update).toHaveBeenCalledWith({
        where: { id: 55 }, data: expect.objectContaining({ notify_pending: true }),
      });
      expect(res.body.details.updatedConcerts[0].notifyPending).toBe(true);
    });

    it('merged into a festival row: flags the act and says which scraped show it was', async () => {
      // Bandsintown lists each act at a festival as its own event, so the
      // second act's show has an event id of its own and is matched by name.
      prisma.concert.findMany.mockResolvedValue([{
        id: 77, event_id: 'bit_9', name: 'Opeth @ Copenhell', venue: 'Copenhell', city: 'Copenhagen', country: 'DK',
        concert_date: new Date('2027-06-17T00:00:00Z'), latitude: '55.69', longitude: '12.61',
        festival: false, source: 'bandsintown', notify_pending: false,
        bands: [{ band: 1, band_rel: { name: 'Opeth' } }],
      }]);
      const incoming = {
        country: 'DK', city: 'Copenhagen', venue: 'Copenhell', concert_date: '2027-06-17T00:00:00Z',
        latitude: '55.69', longitude: '12.61', event_id: 'bit_10', name: 'Gojira @ Copenhell',
        source: 'bandsintown', bands: [{ band_id: 2 }],
      };

      const res = await request(app).post('/bulk').set(...authHeader(system)).send({ concerts: [incoming], notify: true });

      expect(res.body.inserted).toBe(0);
      expect(prisma.concertBandReference.createMany).toHaveBeenCalledWith({
        data: [{ concert: 77, band: 2, notify_pending: true }], skipDuplicates: true,
      });
      expect(prisma.concert.update).toHaveBeenCalledWith({ where: { id: 77 }, data: { notify_pending: true } });
      expect(res.body.details.duplicateConcerts[0]).toMatchObject({
        concertId: 77, event_id: 'bit_9', incoming_event_id: 'bit_10', notifyPending: true,
      });
    });

    it('merged into a festival row: hands back a sell-out, which only the event-id path used to report', async () => {
      // A festival is matched by its name, so a sell-out was reported only for
      // shows recognised by their event id.
      prisma.concert.findMany.mockResolvedValue([{
        id: 77, event_id: 'bit_9', name: 'Opeth @ Copenhell', venue: 'Copenhell', city: 'Copenhagen', country: 'DK',
        concert_date: new Date('2027-06-17T00:00:00Z'), latitude: '55.69', longitude: '12.61',
        festival: false, source: 'bandsintown', notify_pending: false, sold_out: false,
        bands: [{ band: 1, band_rel: { name: 'Opeth' } }],
      }]);
      const incoming = {
        country: 'DK', city: 'Copenhagen', venue: 'Copenhell', concert_date: '2027-06-17T00:00:00Z',
        latitude: '55.69', longitude: '12.61', event_id: 'bit_10', name: 'Gojira @ Copenhell',
        source: 'bandsintown', sold_out: true, bands: [{ band_id: 2 }],
      };

      const res = await request(app).post('/bulk').set(...authHeader(system)).send({ concerts: [incoming] });

      expect(res.body.newlySoldOut).toMatchObject([{ concertId: 77, city: 'Copenhagen' }]);
    });

    it('stays quiet for a sync that will not announce it', async () => {
      prisma.concert.findMany.mockResolvedValue([{
        id: 77, event_id: 'bit_9', name: 'Opeth @ Copenhell', venue: 'Copenhell', city: 'Copenhagen', country: 'DK',
        concert_date: new Date('2027-06-17T00:00:00Z'), latitude: '55.69', longitude: '12.61',
        festival: false, source: 'bandsintown', notify_pending: false,
        bands: [{ band: 1, band_rel: { name: 'Opeth' } }],
      }]);
      const incoming = {
        country: 'DK', city: 'Copenhagen', venue: 'Copenhell', concert_date: '2027-06-17T00:00:00Z',
        latitude: '55.69', longitude: '12.61', event_id: 'bit_10', name: 'Gojira @ Copenhell',
        source: 'bandsintown', bands: [{ band_id: 2 }],
      };

      const res = await request(app).post('/bulk').set(...authHeader(system)).send({ concerts: [incoming] });

      expect(prisma.concertBandReference.createMany).toHaveBeenCalledWith({
        data: [{ concert: 77, band: 2, notify_pending: false }], skipDuplicates: true,
      });
      expect(prisma.concert.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: { notify_pending: true } }));
      expect(res.body.details.duplicateConcerts[0]).not.toHaveProperty('notifyPending');
    });
  });

  describe('the sources that listed a show (THO-775)', () => {
    const tho775Ingest = async (concerts) => request(app).post('/bulk').set(...authHeader(system)).send({ concerts });

    it('stores a new show with the one source that listed it', async () => {
      await tho775Ingest([{ ...concert('Annexet'), source: 'songkick' }]);

      expect(prisma.concert.create.mock.calls[0][0].data).toMatchObject({ source: 'songkick', sources: ['songkick'] });
    });

    it('stores an empty list for a show with no source, never a null', async () => {
      await tho775Ingest([concert('Annexet')]);

      expect(prisma.concert.create.mock.calls[0][0].data.sources).toEqual([]);
    });

    it('stores both sources when Songkick and Bandsintown listed it in one payload', async () => {
      const placed = { latitude: '59.2937', longitude: '18.0810' };
      await tho775Ingest([
        { ...concert('Annexet'), ...placed, source: 'songkick', event_id: 'sk_775' },
        { ...concert('Annexet'), ...placed, source: 'bandsintown', event_id: 'bit_775' },
      ]);

      expect(prisma.concert.create).toHaveBeenCalledTimes(1);
      expect(prisma.concert.create.mock.calls[0][0].data).toMatchObject({
        source: 'songkick', sources: ['songkick', 'bandsintown'],
      });
    });

    it('adds the other source to a show it already has by event id', async () => {
      prisma.concert.findUnique.mockResolvedValue({
        id: 55, event_id: 'sk_775', name: 'Gojira', venue: 'Annexet', city: 'Stockholm', country: 'SE', city_id: 7,
        concert_date: new Date('2027-05-01T19:00:00Z'), source: 'songkick', sources: ['songkick'],
        sold_out: false, _count: { bands: 1 },
      });
      prisma.concertBandReference.findMany.mockResolvedValue([{ band: 1 }]);
      prisma.concert.update.mockResolvedValue({});

      await tho775Ingest([{ ...concert('Annexet'), event_id: 'sk_775', source: 'bandsintown' }]);

      const data = prisma.concert.update.mock.calls.map(([call]) => call.data);
      expect(data.some((d) => JSON.stringify(d.sources) === '["songkick","bandsintown"]')).toBe(true);
      // The stored time is Songkick's and stays read as Songkick's.
      expect(data.every((d) => !('source' in d))).toBe(true);
    });
  });

  describe('a scrape of a show it already has by event id', () => {
    // This branch wrote the scrape's ticket fields and bill straight onto the
    // row, so it had neither of the safeguards the duplicate path grew: a
    // source's default "in stock" overwrote a sale day, and the bill was read
    // for bands to link and then dropped.
    const row = (over = {}) => ({
      id: 55, event_id: 'sk_1', name: 'Ghost @ Annexet', venue: 'Annexet', city: 'Stockholm', country: 'SE',
      concert_date: new Date('2027-05-01T19:00:00Z'), latitude: null, longitude: null,
      on_sale: false, sold_out: false, ticket_sale_start: null, metadata: null, notify_pending: false,
      _count: { bands: 1 }, ...over,
    });
    const send = (over) => request(app).post('/bulk').set(...authHeader(system))
      .send({ concerts: [{ ...concert('Annexet'), event_id: 'sk_1', ...over }] });

    beforeEach(() => {
      prisma.concert.update.mockResolvedValue({});
      // The one band is already on the bill, so nothing here is about links.
      prisma.concertBandReference.findMany.mockResolvedValue([{ band: 1 }]);
    });

    it('lets a bare "in stock" neither clear a sale day nor contradict it', async () => {
      // Songkick and Bandsintown both mark a listing in stock by default. Taken
      // at its word, that fired "on sale now" to every follower of the show
      // months before the sale opened.
      prisma.concert.findUnique.mockResolvedValue(row({ ticket_sale_start: new Date('2099-10-09T00:00:00Z') }));

      const res = await send({ on_sale: true, sold_out: false });

      expect(prisma.concert.update).not.toHaveBeenCalled();
      expect(res.body.details.duplicateConcerts[0]).toMatchObject({ concertId: 55 });
    });

    it('records a sell-out, and hands the show back as newly sold out once', async () => {
      prisma.concert.findUnique.mockResolvedValue(row({ on_sale: true }));

      const res = await send({ sold_out: true, on_sale: true });

      expect(prisma.concert.update).toHaveBeenCalledWith({
        where: { id: 55 }, data: { sold_out: true, on_sale: false },
      });
      expect(res.body.newlySoldOut).toHaveLength(1);
    });

    it('stores the bill when the scrape saw more of it, cleaned', async () => {
      prisma.concert.findUnique.mockResolvedValue(row({ metadata: '["Ghost"]' }));

      await send({ metadata: '["Ghost","Hexvessel11.2K Followers"]' });

      expect(prisma.concert.update).toHaveBeenCalledWith({
        where: { id: 55 }, data: { metadata: '["Ghost","Hexvessel"]' },
      });
    });

    it('keeps the bill it has when the scrape saw less of it', async () => {
      prisma.concert.findUnique.mockResolvedValue(row({ metadata: '["Ghost","Hexvessel","Tribulation"]' }));

      await send({ metadata: '["Ghost"]' });

      expect(prisma.concert.update).not.toHaveBeenCalled();
    });
  });

  describe('one candidate read and one lock per batch (THO-968)', () => {
    // The duplicate check read every concert within seven days either side of
    // each new show, from every city, once per show, all inside one 60 s
    // transaction; and two overlapping /bulk calls could each insert the same
    // show before the other committed.
    const tho968Shows = (n) => Array.from({ length: n }, (_, k) => ({
      ...concert(`Rum ${k}`), concert_date: `2027-05-0${k + 1}T19:00:00Z`,
    }));
    const tho968Send = (concerts) => request(app).post('/bulk').set(...authHeader(system)).send({ concerts });

    beforeEach(() => {
      prisma.concertBandReference.findMany.mockResolvedValue([]);
      prisma.concert.update.mockResolvedValue({});
      prisma.concert.updateMany.mockResolvedValue({ count: 0 });
    });

    it('reads the duplicate candidates once for a batch of five new shows, not once per show', async () => {
      const res = await tho968Send(tho968Shows(5));

      expect(res.body.inserted).toBe(5);
      expect(prisma.concert.findMany).toHaveBeenCalledTimes(1);
    });

    it('reads no candidates at all for a batch with no dated show', async () => {
      const res = await tho968Send([{ ...concert('Fållan'), concert_date: null }]);

      expect(res.body.inserted).toBe(1);
      expect(prisma.concert.findMany).not.toHaveBeenCalled();
    });

    it('resolves every band from the snapshot it loads, never with a query per band', async () => {
      prisma.band.findMany.mockResolvedValue([
        { id: 1, name: 'Gojira', ticketmaster_id: null },
        { id: 2, name: 'Opeth', ticketmaster_id: 'K8vZ917' },
      ]);
      prisma.concert.findUnique.mockImplementation(async ({ where }) => (where.event_id === 'sk_968' ? {
        id: 55, event_id: 'sk_968', name: 'Opeth', venue: 'Annexet', city: 'Stockholm', country: 'SE',
        concert_date: new Date('2027-05-03T19:00:00Z'), sold_out: false, notify_pending: false, _count: { bands: 0 },
      } : null));

      const res = await tho968Send([
        { ...concert('Fållan', [{ band_id: 1 }, { ticketmaster_id: 'K8vZ917' }]) },
        { ...concert('Annexet', [{ ticketmaster_id: 'K8vZ917' }]), event_id: 'sk_968', concert_date: '2027-05-03T19:00:00Z' },
      ]);

      expect(res.body.details.errors).toEqual([]);
      expect(res.body.inserted).toBe(1);
      expect(res.body.updated).toBe(1);
      expect(prisma.band.findUnique).not.toHaveBeenCalled();
      expect(prisma.band.findFirst).not.toHaveBeenCalled();
      expect(prisma.band.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.band.findMany.mock.calls[0][0].select).toMatchObject({ id: true, name: true, ticketmaster_id: true });
      expect(prisma.concertBandReference.createMany).toHaveBeenCalledWith({
        data: [{ concert: 100, band: 1, notify_pending: false }, { concert: 100, band: 2, notify_pending: false }],
        skipDuplicates: true,
      });
      expect(prisma.concertBandReference.createMany).toHaveBeenCalledWith({
        data: [{ concert: 55, band: 2, notify_pending: false }], skipDuplicates: true,
      });
    });

    it('counts a show sent twice in one batch once: the second is a duplicate of the first', async () => {
      // Without positions deduplicateByCoords leaves both in, so it is the
      // stored-row check that has to see the row the first one just made.
      const res = await tho968Send([concert('Fållan'), concert('Fållan')]);

      expect(res.body.inserted).toBe(1);
      expect(res.body.duplicates).toBe(1);
      expect(prisma.concert.create).toHaveBeenCalledTimes(1);
      expect(res.body.details.duplicateConcerts[0]).toMatchObject({ index: 1, concertId: 100 });
    });

    it("stores one night once when a support's listing comes first, with everyone on it (THO-1361)", async () => {
      prisma.band.findMany.mockResolvedValue([
        { id: 1, name: 'Northlane', ticketmaster_id: null },
        { id: 2, name: 'Vana', ticketmaster_id: null },
        { id: 3, name: 'Cenobia', ticketmaster_id: null },
      ]);
      prisma.concertBandReference.findMany.mockResolvedValue([{ band: 2 }]);
      const support = { ...concert('Academy 2', [{ band_id: 2 }]), name: 'Vana @ Academy 2', metadata: '["Vana"]' };
      const headline = { ...concert('O2 Ritz', [{ band_id: 1 }]), name: 'Northlane', metadata: '["Northlane","Vana","Cenobia"]' };

      const res = await tho968Send([support, headline]);

      expect(res.body.details.errors).toEqual([]);
      expect(res.body.inserted).toBe(1);
      expect(res.body.duplicates).toBe(1);
      expect(prisma.concertBandReference.createMany).toHaveBeenLastCalledWith({
        data: [{ concert: 100, band: 1, notify_pending: false }, { concert: 100, band: 3, notify_pending: false }],
        skipDuplicates: true,
      });

      // The other way round, on a lineup that names a support nobody had stored.
      prisma.band.findMany.mockResolvedValue([{ id: 1, name: 'Northlane', ticketmaster_id: null }, { id: 2, name: 'Vana', ticketmaster_id: null }]);
      const stored = {
        id: 55, event_id: null, ...headline, concert_date: new Date(headline.concert_date),
        bands: [{ band: 1, band_rel: { name: 'Northlane' } }],
      };
      prisma.concert.findMany.mockResolvedValue([stored]);
      expect((await tho968Send([support])).body).toMatchObject({ inserted: 0, duplicates: 1 });
    });

    it('lets a show rolled back to its savepoint leave no trace, so the same night after it still goes in', async () => {
      prisma.concert.create
        .mockImplementationOnce(async () => { throw new Error('insert failed'); })
        .mockImplementationOnce(async ({ data }) => ({ id: 101, ...data }));

      const res = await tho968Send([concert('Fållan'), concert('Fållan')]);

      expect(res.body.errors).toBe(1);
      expect(res.body.inserted).toBe(1);
      expect(res.body.details.insertedConcerts[0]).toMatchObject({ index: 1, concertId: 101 });
    });

    it('takes the advisory lock first, bounded, before it reads a band or a candidate', async () => {
      await tho968Send(tho968Shows(2));
      await tho968Send(tho968Shows(1));

      expect(prisma.statements.slice(0, 2)).toEqual([
        "SET LOCAL lock_timeout = '45s'",
        'SELECT pg_advisory_xact_lock(?::bigint)',
      ]);
      const lockCalls = prisma.$executeRaw.mock.calls.filter(([strings]) => strings.join('?').includes('pg_advisory_xact_lock'));
      // One key for every request: a key per band would let two syncs of a
      // co-headlined show run side by side.
      expect(lockCalls).toHaveLength(2);
      expect(Number.isInteger(lockCalls[0][1])).toBe(true);
      expect(lockCalls[1][1]).toBe(lockCalls[0][1]);
      const lockOrder = prisma.$executeRaw.mock.invocationCallOrder[1];
      expect(lockOrder).toBeLessThan(prisma.band.findMany.mock.invocationCallOrder[0]);
      expect(lockOrder).toBeLessThan(prisma.concert.findMany.mock.invocationCallOrder[0]);
    });
  });
});

describe('POST /:concertId/enrich-lineup', () => {
  // The lineup pass links a festival's acts from its event page. An act linked
  // here first finds itself already on the bill when its own scrape comes in,
  // so this is the one chance to announce it.
  const enrich = (body) => request(app).post('/77/enrich-lineup')
    .set(...authHeader({ id: 'scraper', role: 'SYSTEM' })).send(body);

  beforeEach(() => {
    prisma.band.findMany.mockResolvedValue([{ id: 1, name: 'Opeth' }, { id: 2, name: 'Gojira' }]);
    prisma.concertBandReference.findMany.mockResolvedValue([{ band: 1 }]);
    prisma.concertBandReference.createMany.mockResolvedValue({ count: 1 });
    prisma.concert.update.mockResolvedValue({});
  });

  it('flags the acts it links when the scheduled sync will announce them', async () => {
    const res = await enrich({ band_names: ['Opeth', 'Gojira'], notify: true });

    expect(res.body.linked).toBe(1);
    expect(prisma.concertBandReference.createMany).toHaveBeenCalledWith({
      data: [{ concert: 77, band: 2, notify_pending: true }], skipDuplicates: true,
    });
    expect(prisma.concert.update).toHaveBeenCalledWith({
      where: { id: 77 }, data: expect.objectContaining({ notify_pending: true }),
    });
  });

  it('stays quiet for any other caller', async () => {
    await enrich({ band_names: ['Opeth', 'Gojira'] });

    expect(prisma.concertBandReference.createMany).toHaveBeenCalledWith({
      data: [{ concert: 77, band: 2, notify_pending: false }], skipDuplicates: true,
    });
    expect(prisma.concert.update.mock.calls[0][0].data).not.toHaveProperty('notify_pending');
  });

  // The enricher can post one stage of a festival. Writing that over the stored
  // bill lost the unlinked names, the only record of a support act nobody has
  // wishlisted, so the longer bill wins here as it does in /bulk (lineupGrew).
  const tho1102UpdatedMetadata = () => prisma.concert.update.mock.calls
    .map(([args]) => args.data)
    .filter((data) => 'metadata' in data);

  it('keeps the stored bill when the cleaned lineup is not longer', async () => {
    prisma.concert.findUnique.mockResolvedValue({ name: 'Copenhell', metadata: '["Opeth","Gojira","Mastodon"]' });

    const res = await enrich({ band_names: ['Opeth', 'Gojira'] });

    expect(res.status).toBe(200);
    expect(tho1102UpdatedMetadata()).toEqual([]);
    // Linking is unaffected: Gojira is still put on the bill.
    expect(prisma.concertBandReference.createMany).toHaveBeenCalledWith({
      data: [{ concert: 77, band: 2, notify_pending: false }], skipDuplicates: true,
    });
  });

  it('writes the bill when the cleaned lineup names more acts', async () => {
    prisma.concert.findUnique.mockResolvedValue({ name: 'Copenhell', metadata: '["Opeth"]' });

    await enrich({ band_names: ['Opeth', 'Gojira', 'Mastodon'] });

    expect(tho1102UpdatedMetadata()).toEqual([{ metadata: '["Opeth","Gojira","Mastodon"]' }]);
  });

  it("counts canonically, so 'Architects (UK)' over 'Architects' is not longer", async () => {
    prisma.concert.findUnique.mockResolvedValue({ name: 'Copenhell', metadata: '["Architects"]' });

    await enrich({ band_names: ['Architects (UK)'] });

    expect(tho1102UpdatedMetadata()).toEqual([]);
  });
});

/**
 * The full routing surface of this file, in registration order.
 *
 * This exists to make splitting bands.js safe. It is not a description of good
 * design — it is a fingerprint. Moving a route to another module is fine as
 * long as the aggregate router still presents exactly this, and if it does not,
 * this test names the route that went missing rather than leaving it to be
 * found in production.
 *
 * The trailing count is how many handlers sit on the route, so a lost `auth` or
 * `roleCheck` fails here too.
 */
const EXPECTED_ROUTES = [
  'POST /bulk [4]',
  'GET /bands/search [2]',
  'GET /upcoming/bands [2]',
  'GET /bands [2]',
  'POST /bands/:bandId/sync-concerts [4]',
  'POST /bands/:bandId/reconcile [3]',
  'POST /bands [6]',
  'POST /bands/quick-add [4]',
  // auth + artistLookupRateLimit + handler. This route used to be reachable
  // with no token at all, and it calls matchBandToSpotify — a write plus a
  // Spotify quota burn — so it was an unauthenticated, unmetered proxy.
  'GET /bands/:bandId/upcoming [3]',
  'GET /bands/:bandId/related [2]',
  'POST /bands/:bandId/refresh-urls [3]',
  'PATCH /bands/:bandId [5]',
  'DELETE /bands/:bandId [3]',
  // Same treatment as /upcoming below, and for the same reason: it reaches
  // Last.fm and Spotify on the caller's behalf.
  'GET /bands/recommended [3]',
  'GET /bands/artist-search [3]',
  'POST /bands/sync-spotify-ids [3]',
  'POST /bands/sync-photos [3]',
  'POST /bands/sync-all [3]',
  'POST /sync-weather [3]',
  'POST /bands/sync-setlists [3]',
  'GET /bandsintown/enrich-pending [3]',
  'GET /weather-pending [3]',
  'GET /bands/setlist-pending [3]',
  'PATCH /bands/setlists/bulk [3]',
  'DELETE /concerts/:concertId [3]',
  'PATCH /concerts/:concertId [3]',
  'POST /:concertId/enrich-lineup [3]',
  // auth + setlistFmLimit + handler: both spend the server's setlist.fm key.
  'GET /bands/:bandId/setlist-history [3]',
  'GET /setlist-lookup [3]',
  'POST /bands/:bandId/merge-into/:targetId [3]',
];

describe('the setlist.fm routes', () => {
  // They spend the server's own setlist.fm key, which every account shares
  // and which setlist.fm caps per day. With no limit, one account — or one
  // runaway loop — could spend it for everyone.
  it('stop one account at its budget without stopping anyone else', async () => {
    const require = createRequire(import.meta.url);
    const setlistFm = require('../../utils/setlistFm.js');
    vi.spyOn(setlistFm, 'fetchSetlistById').mockResolvedValue({ id: '63de4613', artist: {} });
    prisma.band.findFirst.mockResolvedValue(null);
    const lookup = (user) => request(app).get('/setlist-lookup').query({ id: '63de4613' }).set(...authHeader({ id: user }));

    for (let i = 0; i < 100; i++) {
      // eslint-disable-next-line no-await-in-loop
      expect((await lookup('greedy')).status).toBe(200);
    }

    expect((await lookup('greedy')).status).toBe(429);
    expect((await lookup('someone-else')).status).toBe(200);
  });
});

describe('the routing surface', () => {
  it('registers exactly the routes it did before, in the same order', () => {
    expect(routeManifest(router)).toEqual(EXPECTED_ROUTES);
  });
});

describe('adding a band to a wishlist that is not yours', () => {
  // wishlistId arrived in the request body and went straight into
  // wishlist_id. Wishlist.user_id is unique — one wishlist per account — and
  // ids are sequential autoincrement ints, so counting up from 1 planted a
  // band on every account in the system. routes/data/wishlists/notify.js then fans
  // that band's new concerts out to the victim's Discord webhook.
  beforeEach(() => {
    prisma.band.findFirst = vi.fn(async () => ({ id: 92, name: 'Gojira' }));
    prisma.wishlist.findFirst = vi.fn(async () => null);
    prisma.wishlistBandReference.upsert = vi.fn(async () => ({}));
    prisma.wishlistBandReference.create = vi.fn(async () => ({}));
  });

  it('refuses quick-add against a stranger\'s wishlist', async () => {
    const res = await request(app)
      .post('/bands/quick-add')
      .set(...authHeader({ id: 'user-1', role: 'USER' }))
      .send({ name: 'Gojira', wishlistId: 3, tier: 'LOVE' });

    expect(res.status).toBe(403);
    expect(prisma.wishlistBandReference.upsert).not.toHaveBeenCalled();
  });

  it('refuses the full create route against a stranger\'s wishlist too', async () => {
    const res = await request(app)
      .post('/bands')
      .set(...authHeader({ id: 'user-1', role: 'USER' }))
      .send({ name: 'Gojira', wishlistId: 3 });

    expect(res.status).toBe(403);
    expect(prisma.wishlistBandReference.create).not.toHaveBeenCalled();
  });

  it('checks the wishlist against the caller, not merely that it exists', async () => {
    await request(app)
      .post('/bands/quick-add')
      .set(...authHeader({ id: 'user-1', role: 'USER' }))
      .send({ name: 'Gojira', wishlistId: 3 });

    expect(prisma.wishlist.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 3, user_id: 'user-1' }),
    }));
  });

  it('still adds to your own wishlist', async () => {
    prisma.wishlist.findFirst = vi.fn(async () => ({ id: 3 }));

    const res = await request(app)
      .post('/bands/quick-add')
      .set(...authHeader({ id: 'user-1', role: 'USER' }))
      .send({ name: 'Gojira', wishlistId: 3, tier: 'LOVE' });

    expect(res.status).toBe(201);
    expect(prisma.wishlistBandReference.upsert).toHaveBeenCalled();
  });

  it('still creates a band when no wishlist is named at all', async () => {
    const res = await request(app)
      .post('/bands/quick-add')
      .set(...authHeader({ id: 'user-1', role: 'USER' }))
      .send({ name: 'Gojira' });

    expect(res.status).toBe(201);
    expect(prisma.wishlist.findFirst).not.toHaveBeenCalled();
  });
});

describe('auth', () => {
  it('turns away an unauthenticated write', async () => {
    const res = await request(app).post('/bands/quick-add').send({ name: 'Opeth' });
    expect(res.status).toBe(401);
  });

  it('turns away a non-admin on an admin job', async () => {
    const res = await request(app).post('/bands/sync-all').set(...authHeader({ role: 'USER' }));
    expect(res.status).toBe(403);
  });

  it('requires a signed-in caller for the band search and list endpoints', async () => {
    for (const path of ['/bands/search?q=opeth', '/upcoming/bands', '/bands']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await request(app).get(path);
      expect(res.status).toBe(401);
    }
  });
});

describe('the handlers actually run', () => {
  // The manifest proves a route is registered; it does not prove the handler
  // can execute. Splitting wishlists.js dropped a top-level helper and left two
  // endpoints returning 500 with every routing and auth test still green. These
  // exercise the bodies of the reads the frontend depends on.
  beforeEach(() => {
    prisma.band.findMany.mockResolvedValue([
      { id: 1, name: 'Opeth', songkick_url: 'sk', bandsintown_url: 'bit', concerts: [] },
    ]);
    prisma.band.findUnique.mockResolvedValue({ id: 1, name: 'Opeth', concerts: [] });
    prisma.concert.findMany.mockResolvedValue([]);
    prisma.concertBandReference.findMany.mockResolvedValue([]);
  });

  it('serves the upcoming-bands list', async () => {
    const res = await request(app).get('/upcoming/bands').set(...authHeader());
    expect(res.status).toBe(200);
  });

  it('serves the band list', async () => {
    const res = await request(app).get('/bands').set(...authHeader());
    expect(res.status).toBe(200);
  });

  // THO-381: five aggregate queries over every band per request, open to a loop.
  it('answers a second upcoming-bands request within a minute without querying again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-10-19T12:00:00Z'));
      await request(app).get('/upcoming/bands').set(...authHeader()).expect(200);
      expect(prisma.band.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(4);
      vi.clearAllMocks();

      vi.setSystemTime(new Date('2026-10-19T12:00:59Z'));
      const res = await request(app).get('/upcoming/bands').set(...authHeader({ id: 'user-2' })).expect(200);
      expect(res.body).toHaveLength(1);
      expect(prisma.band.findMany).not.toHaveBeenCalled();
      expect(prisma.$queryRaw).not.toHaveBeenCalled();

      vi.setSystemTime(new Date('2026-10-19T12:01:01Z'));
      await request(app).get('/upcoming/bands').set(...authHeader()).expect(200);
      expect(prisma.band.findMany).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends every source that listed each upcoming show (THO-775)', async () => {
    prisma.band.findUnique.mockResolvedValue({ id: 1, name: 'Opeth', spotify_id: 'x', image_url: null });
    prisma.concert.findMany.mockResolvedValue([{
      id: 9, name: 'Opeth @ Zenith', venue: 'Zenith', city: 'Munich', country: 'DE',
      concert_date: new Date('2099-03-04T19:00:00Z'), metadata: null,
      source: 'songkick', sources: ['songkick', 'bandsintown'], bands: [],
    }]);

    const res = await request(app).get('/bands/1/upcoming').set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(200);
    expect(res.body.upcoming[0]).toMatchObject({ source: 'songkick', sources: ['songkick', 'bandsintown'] });
    expect(prisma.concert.findMany.mock.calls[0][0].select).toMatchObject({ source: true, sources: true });
  });

  it('serves one band\'s upcoming shows to a signed-in caller', async () => {
    const res = await request(app).get('/bands/1/upcoming').set(...authHeader({ id: 'user-1' }));
    expect(res.status).toBe(200);
  });

  it('lists a show tonight with no start time on the band page (THO-1314)', async () => {
    // A show without a start time is stored at 00:00Z of its day, so a
    // lower bound of "now" drops it from the first minute of that day.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-23T18:00:00Z'));
      const tonight = new Date('2026-12-23T00:00:00Z');
      prisma.band.findUnique.mockResolvedValue({ id: 3, name: 'Opeth', spotify_id: 'x', image_url: null });
      prisma.concert.findMany.mockImplementation(async ({ where }) => (
        where.concert_date && tonight >= where.concert_date.gte
          ? [{ id: 9, name: null, venue: 'Zenith', city: 'Munich', country: 'DE', concert_date: tonight, metadata: null, bands: [] }]
          : []));

      const res = await request(app).get('/bands/3/upcoming').set(...authHeader({ id: 'user-1' }));

      expect(res.status).toBe(200);
      expect(res.body.upcoming).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts tonight\'s show with no start time as upcoming in the band overview, not as the last one played (THO-1314)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-23T18:00:00Z'));
      const boundary = new Date('2026-12-23T00:00:00.000Z');

      await request(app).get('/upcoming/bands').set(...authHeader()).expect(200);

      const countWhere = prisma.band.findMany.mock.calls[0][0].select._count.select.concerts.where;
      expect(countWhere.concert_rel.concert_date.gte).toEqual(boundary);
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(4);
      const calls = prisma.$queryRaw.mock.calls;
      for (const call of calls) expect(call.slice(1)).toEqual([boundary]);
      // Call order: next show, last show, countries, cities.
      expect(calls[1][0].join('?')).toContain('concert_date <');
      for (const i of [0, 2, 3]) expect(calls[i][0].join('?')).toContain('concert_date >=');
    } finally {
      vi.useRealTimers();
    }
  });

  it('turns away an unauthenticated caller, who would otherwise spend our Spotify quota', async () => {
    // The handler calls matchBandToSpotify, which writes to the band row and
    // burns a third-party request. Open to the world that is a free proxy.
    const res = await request(app).get('/bands/1/upcoming');
    expect(res.status).toBe(401);
  });
});

// Three sites detach media before deleting the ConcertAttendance rows that
// gate it. All three once passed the CONCERT id into detachAttendances, which
// reads and deletes ConcertMedia by ATTENDANCE id — both autoincrement ints in
// the same table space, so the bug either detached nothing (then the Restrict
// key rolled the whole transaction back on any orphan with real attendance)
// or, on an id collision, renamed an unrelated user's show folder into
// _detached and deleted their media rows. Each test below asserts the actual
// argument shape passed to concertMedia.findMany, with the concert id and the
// attendance id deliberately different numbers so a regression cannot pass by
// coincidence.
describe('DELETE /concerts/:concertId', () => {
  beforeEach(() => {
    prisma.concert.findUnique.mockResolvedValue({ id: 55 });
    prisma.concertAttendance.findMany.mockResolvedValue([{ id: 501 }]);
    prisma.concertMedia.findMany.mockResolvedValue([]);
    prisma.concertBandReference.deleteMany.mockResolvedValue({ count: 0 });
    prisma.concertAttendance.deleteMany.mockResolvedValue({ count: 1 });
    prisma.concert.delete.mockResolvedValue({ id: 55 });
  });

  it('detaches media by this concert\'s attendance ids, not the concert id, before the rows go', async () => {
    const res = await request(app).delete('/concerts/55').set(...authHeader({ role: 'ADMIN' }));

    expect(res.status).toBe(200);
    expect(prisma.concertAttendance.findMany).toHaveBeenCalledWith({
      where: { concert_id: 55 },
      select: { id: true },
    });
    // Names the attendance id (501), not the concert id (55) — the swap this
    // guards against would have made this [55] instead.
    expect(prisma.concertMedia.findMany).toHaveBeenCalledWith({
      where: { attendance_id: { in: [501] } },
      select: { rel_path: true, sha256: true },
    });
    // Order matters: deleting the index before every folder move has
    // succeeded is not recoverable. See utils/mediaDetach.js.
    const mediaCallOrder = prisma.concertMedia.findMany.mock.invocationCallOrder[0];
    const deleteCallOrder = prisma.concertAttendance.deleteMany.mock.invocationCallOrder[0];
    expect(mediaCallOrder).toBeLessThan(deleteCallOrder);
  });
});

describe('PATCH /concerts/:concertId (THO-998)', () => {
  const adminTho998 = () => authHeader({ role: 'ADMIN' });
  const storedTho998 = {
    id: 55, city_id: 4, venue_id: 9, venue: 'Tavastia', city: 'Helsinki',
    concert_date: new Date('2031-04-01T19:00:00Z'), latitude: '60.1', longitude: '24.9',
  };
  const patchTho998 = (body, headers = adminTho998()) => request(app).patch('/concerts/55').set(...headers).send(body);

  beforeEach(() => {
    prisma.concert.findUnique.mockResolvedValue(storedTho998);
    prisma.concert.findMany.mockResolvedValue([]);
    prisma.concert.update.mockImplementation(async ({ data }) => ({ ...storedTho998, ...data }));
    prisma.concert.updateMany.mockResolvedValue({ count: 0 });
    prisma.venue.update.mockResolvedValue({});
  });

  it('is for admins only', async () => {
    await request(app).patch('/concerts/55').send({ venue: 'X' }).expect(401);
    await patchTho998({ venue: 'X' }, authHeader({ role: 'USER' })).expect(403);
    await patchTho998({ venue: 'X' }, authHeader({ role: 'SYSTEM' })).expect(403);
    expect(prisma.concert.update).not.toHaveBeenCalled();
  });

  it('answers 400 for a bad id or body and 404 for no such show, writing nothing', async () => {
    await request(app).patch('/concerts/abc').set(...adminTho998()).send({ venue: 'X' }).expect(400);
    await patchTho998({}).expect(400);
    await patchTho998({ latitude: 95, longitude: 0 }).expect(400);
    prisma.concert.findUnique.mockResolvedValue(null);
    await patchTho998({ venue: 'X' }).expect(404);
    expect(prisma.concert.update).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('moves the show, its Venue row and every other show at that venue, and says which', async () => {
    prisma.concert.findMany.mockResolvedValue([{ id: 70 }, { id: 71 }]);

    const res = await patchTho998({ latitude: 60.1693, longitude: '24.9312' });

    expect(res.status).toBe(200);
    expect(prisma.concert.findMany).toHaveBeenCalledWith({
      where: { venue_id: 9, id: { not: 55 } }, select: { id: true, latitude: true, longitude: true },
    });
    expect(prisma.venue.update).toHaveBeenCalledWith({ where: { id: 9 }, data: { latitude: 60.1693, longitude: 24.9312 } });
    expect(prisma.concert.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [70, 71] } }, data: { latitude: '60.1693', longitude: '24.9312' },
    });
    expect(prisma.concert.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 55 }, data: { latitude: '60.1693', longitude: '24.9312', weather: expect.anything() },
    }));
    expect(res.body.moved_ids).toEqual([70, 71]);
    expect(res.body.concert).toMatchObject({ id: 55, latitude: '60.1693', longitude: '24.9312' });
  });

  it('moves only the show when it has no Venue row, and says none moved', async () => {
    prisma.concert.findUnique.mockResolvedValue({ ...storedTho998, venue_id: null });

    const res = await patchTho998({ latitude: 1, longitude: 2 });

    expect(res.status).toBe(200);
    expect(prisma.venue.update).not.toHaveBeenCalled();
    expect(prisma.concert.findMany).not.toHaveBeenCalled();
    expect(prisma.concert.updateMany).not.toHaveBeenCalled();
    expect(res.body.moved_ids).toEqual([]);
  });

  it('does not touch other shows when nobody else is at the venue', async () => {
    await patchTho998({ latitude: 1, longitude: 2 }).expect(200);
    expect(prisma.venue.update).toHaveBeenCalledTimes(1);
    expect(prisma.concert.updateMany).not.toHaveBeenCalled();
  });

  it('points a renamed venue at the Venue its name names, and leaves the old row alone', async () => {
    prisma.$queryRaw.mockResolvedValueOnce([{ id: 33 }]);

    const res = await patchTho998({ venue: ' Nalen ' });

    expect(res.status).toBe(200);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    // venueId's INSERT ... ON CONFLICT, filed under this show's city.
    const [strings, ...values] = prisma.$queryRaw.mock.calls[0];
    expect(strings.join('?')).toContain('INSERT INTO "Venue"');
    expect(values).toContain(4);
    expect(values).toContain('Nalen');
    expect(prisma.concert.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 55 }, data: { venue: 'Nalen', venue_id: 33 },
    }));
    // Nothing else is renamed or moved: the show keeps its pin.
    expect(prisma.venue.update).not.toHaveBeenCalled();
    expect(prisma.concert.updateMany).not.toHaveBeenCalled();
  });

  it('puts a new position on the venue it was moved to, not the one it left', async () => {
    prisma.$queryRaw.mockResolvedValueOnce([{ id: 33 }]);
    prisma.concert.findMany.mockResolvedValue([{ id: 80 }]);

    const res = await patchTho998({ venue: 'Nalen', latitude: 59.33, longitude: 18.06 });

    expect(prisma.concert.findMany).toHaveBeenCalledWith({ where: { venue_id: 33, id: { not: 55 } }, select: { id: true, latitude: true, longitude: true } });
    expect(prisma.venue.update).toHaveBeenCalledWith({ where: { id: 33 }, data: { latitude: 59.33, longitude: 18.06 } });
    expect(res.body.moved_ids).toEqual([80]);
  });

  it('sets the venue text with no Venue row for a show that has no city', async () => {
    prisma.concert.findUnique.mockResolvedValue({ ...storedTho998, city_id: null, venue_id: null });

    await patchTho998({ venue: 'Nalen' }).expect(200);

    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.concert.update).toHaveBeenCalledWith(expect.objectContaining({ data: { venue: 'Nalen', venue_id: null } }));
  });

  it('moves a past show\'s date and keeps its time of day', async () => {
    prisma.concert.findUnique.mockResolvedValue({ ...storedTho998, concert_date: new Date('2020-05-01T18:00:00Z') });

    const res = await patchTho998({ concert_date: '2020-05-02' });

    expect(res.status).toBe(200);
    expect(prisma.concert.update.mock.calls[0][0].data.concert_date.toISOString()).toBe('2020-05-02T18:00:00.000Z');
  });

  it('puts the position on the Venue the show is at now, not the one the first read saw', async () => {
    prisma.concert.findUnique
      .mockResolvedValueOnce(storedTho998)
      .mockResolvedValueOnce({ city_id: 4, venue_id: 12 });

    await patchTho998({ latitude: 1, longitude: 2 }).expect(200);

    expect(prisma.venue.update).toHaveBeenCalledWith({ where: { id: 12 }, data: { latitude: 1, longitude: 2 } });
  });

  it('writes the show, the venue and the others in one transaction, so a failure leaves none of them moved', async () => {
    prisma.concert.findMany.mockResolvedValue([{ id: 70 }]);
    prisma.concert.update.mockRejectedValue(new Error('boom'));
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await patchTho998({ latitude: 1, longitude: 2 });

    expect(res.status).toBe(500);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    quiet.mockRestore();
  });
});

// The folder renames a detach performs are the one part of these transactions
// Postgres cannot roll back. The rows coming back while the folders stay in
// _detached is the worst of the three outcomes and was the silent one: the
// rebuild skips _detached by design, so it reports no drift at all.
describe('DELETE /concerts/:concertId — when the delete fails after the folders moved', () => {
  let root;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'detach-route-'));
    process.env.MEDIA_ROOT = root;
    const show = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
    await mkdir(show, { recursive: true });
    await writeFile(join(show, 'a.jpg'), 'x');

    prisma.concert.findUnique.mockResolvedValue({ id: 55 });
    prisma.concertAttendance.findMany.mockResolvedValue([{ id: 501 }]);
    // Two shapes: the rows being detached, then the strangers check.
    prisma.concertMedia.findMany.mockImplementation(async ({ where }) => (
      where.attendance_id.in
        ? [{ rel_path: 'user-1/2026-06-12 Oslo - Gojira/a.jpg' }]
        : []
    ));
    prisma.concertMedia.deleteMany.mockResolvedValue({ count: 1 });
    prisma.concertBandReference.deleteMany.mockResolvedValue({ count: 0 });
    prisma.concertAttendance.deleteMany.mockResolvedValue({ count: 1 });
  });

  it('puts the show folder back where it was', async () => {
    prisma.concert.delete.mockRejectedValue(new Error('deadlock detected'));

    const res = await request(app).delete('/concerts/55').set(...authHeader({ role: 'ADMIN' }));
    expect(res.status).toBeGreaterThanOrEqual(500);

    const show = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
    expect(await readdir(show)).toContain('a.jpg');
    expect(await readdir(join(root, 'archive', 'user-1', '_detached'))).toEqual([]);
  });

  it('leaves the folder detached when the delete succeeds, which is the whole point', async () => {
    // The undo must be reachable only from the failure path. A compensating
    // action that also fires on success would undo the feature.
    prisma.concert.delete.mockResolvedValue({ id: 55 });

    const res = await request(app).delete('/concerts/55').set(...authHeader({ role: 'ADMIN' }));
    expect(res.status).toBe(200);

    expect(await readdir(join(root, 'archive', 'user-1', '_detached')))
      .toContain('2026-06-12 Oslo - Gojira');
  });
});

describe('DELETE /bands/:bandId', () => {
  beforeEach(() => {
    prisma.band.findUnique.mockResolvedValue({ id: 9, concerts: [{ concert: 700 }] });
    prisma.wishlistBandReference.deleteMany.mockResolvedValue({ count: 0 });
    prisma.concertBandReference.deleteMany.mockResolvedValue({ count: 1 });
    prisma.band.delete.mockResolvedValue({ id: 9 });
    prisma.concert.findMany.mockResolvedValue([{ id: 700 }]); // the orphan left with zero bands
    prisma.concertAttendance.findMany.mockResolvedValue([{ id: 901 }]);
    prisma.concertMedia.findMany.mockResolvedValue([]);
    prisma.concertAttendance.deleteMany.mockResolvedValue({ count: 1 });
    prisma.concert.deleteMany.mockResolvedValue({ count: 1 });
  });

  it('looks up media by the attendance ids behind an orphaned concert, not the concert id itself', async () => {
    const res = await request(app).delete('/bands/9').set(...authHeader({ role: 'ADMIN' }));

    expect(res.status).toBe(200);
    expect(prisma.concertAttendance.findMany).toHaveBeenCalledWith({
      where: { concert_id: { in: [700] } },
      select: { id: true },
    });
    // Names the attendance id (901), not the orphaned concert id (700).
    expect(prisma.concertMedia.findMany).toHaveBeenCalledWith({
      where: { attendance_id: { in: [901] } },
      select: { rel_path: true, sha256: true },
    });
  });

  it('only sweeps concerts nobody attended', async () => {
    // The sweep used to ask for band-less concerts and nothing else, so a gig
    // someone had been to was swept as debris the moment deleting a band left it
    // without one — the attendance, the concert and every media row gone, the
    // folder in _detached, and the rebuild unable to put it back because it
    // skips _detached and that sidecar names a concert_id that no longer exists.
    await request(app).delete('/bands/9').set(...authHeader({ role: 'ADMIN' }));

    expect(prisma.concert.findMany).toHaveBeenCalledWith({
      where: { id: { in: [700] }, bands: { none: {} }, attendances: { none: {} } },
      select: { id: true },
    });
  });

  it('leaves an attended gig and its photographs entirely alone', async () => {
    // What the query above buys: nothing is detached, nothing is deleted, and
    // the night survives band-less rather than not at all.
    prisma.concert.findMany.mockResolvedValue([]);

    const res = await request(app).delete('/bands/9').set(...authHeader({ role: 'ADMIN' }));

    expect(res.status).toBe(200);
    // Nothing detached: media is only ever read by band here, never by the
    // attendances a detach would move.
    expect(prisma.concertMedia.findMany).not.toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ attendance_id: expect.anything() }),
    }));
    expect(prisma.concertMedia.deleteMany).not.toHaveBeenCalled();
    expect(prisma.concertAttendance.deleteMany).not.toHaveBeenCalled();
    expect(prisma.concert.deleteMany).not.toHaveBeenCalled();
  });

  it('takes the band off its files, in the rows and in the sidecars', async () => {
    // The key SET NULLs band_id on the rows but left the song, and could not
    // reach the sidecars — so the next rebuild wrote the dead id back and had
    // every such file refused by the foreign key.
    const root = await mkdtemp(join(tmpdir(), 'band-untag-'));
    process.env.MEDIA_ROOT = root;
    const show = join(root, 'archive', 'user-1', '2026-06-12 Oslo - Gojira');
    await mkdir(show, { recursive: true });
    await writeFile(join(show, 'concert-media.json'), JSON.stringify({
      version: 1, concert_id: 700, user_id: 'user-1', concert: {},
      files: [
        { name: 'a.mp4', kind: 'VIDEO', band_id: 9, band_name: 'Gojira', song: 'Stranded' },
        { name: 'b.jpg', kind: 'PHOTO', band_id: 3, band_name: 'Alcest', song: null },
      ],
    }));

    prisma.concert.findMany.mockResolvedValue([]);
    prisma.concertMedia.findMany.mockResolvedValue([{ rel_path: 'user-1/2026-06-12 Oslo - Gojira/a.mp4' }]);
    prisma.concertMedia.updateMany = vi.fn(async () => ({ count: 1 }));

    const res = await request(app).delete('/bands/9').set(...authHeader({ role: 'ADMIN' }));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ untaggedFiles: 1, untagFailed: 0 });
    expect(prisma.concertMedia.updateMany).toHaveBeenCalledWith({
      where: { band_id: 9 },
      data: { band_id: null, song: null },
    });
    const { readFile } = await import('node:fs/promises');
    const sidecar = JSON.parse(await readFile(join(show, 'concert-media.json'), 'utf8'));
    expect(sidecar.files).toEqual([
      { name: 'a.mp4', kind: 'VIDEO', band_id: null, band_name: null, song: null },
      { name: 'b.jpg', kind: 'PHOTO', band_id: 3, band_name: 'Alcest', song: null },
    ]);
  });
});

describe('band id validation on the sync routes', () => {
  it('answers 400 for a band id that is not a number', async () => {
    const res = await request(app).post('/bands/abc/sync-concerts').set(...authHeader({ role: 'ADMIN' }));

    expect(res.status).toBe(400);
    expect(prisma.band.findUnique).not.toHaveBeenCalled();
  });

  it('skips a malformed entry in a reconcile rather than throwing on it', async () => {
    prisma.concert.findMany.mockResolvedValueOnce([]);

    const res = await request(app)
      .post('/bands/5/reconcile')
      .set(...authHeader({ role: 'SYSTEM' }))
      .send({ upcoming: [null, 'x', { concert_date: '2030-01-01', venue: 'Debaser', city: 'Stockholm' }] });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ stale_removed: 0, resync_bands: [] });
  });
});

describe('POST /bands/:bandId/reconcile', () => {
  // A concert the scraper no longer reports for this band. Support-act-only,
  // so unlinking the reconciled band leaves it with zero bands and orphans it.
  const staleDbConcert = {
    id: 800,
    event_id: null,
    concert_date: new Date('2030-06-01T20:00:00Z'),
    venue: 'Slakthuset',
    city: 'Stockholm',
    latitude: '59.3',
    longitude: '18.0',
    festival: false,
    bands: [{ band_rel: { id: 3, name: 'Support Act', songkick_url: null, bandsintown_url: null } }],
  };

  beforeEach(() => {
    prisma.concert.findMany
      .mockResolvedValueOnce([staleDbConcert]) // this band's future concerts, checked against `upcoming`
      .mockResolvedValueOnce([{ id: 800 }]); // the orphans query inside the transaction
    prisma.concertBandReference.deleteMany.mockResolvedValue({ count: 1 });
    prisma.concertAttendance.findMany.mockResolvedValue([{ id: 950 }]);
    prisma.concertMedia.findMany.mockResolvedValue([]);
    prisma.concertAttendance.deleteMany.mockResolvedValue({ count: 1 });
    prisma.concert.deleteMany.mockResolvedValue({ count: 1 });
  });

  it('looks up media by the attendance ids behind an orphaned concert, not the concert id itself', async () => {
    const res = await request(app)
      .post('/bands/5/reconcile')
      .set(...authHeader({ role: 'ADMIN' }))
      // Decades away from staleDbConcert's date, so nothing matches and it is
      // flagged stale regardless of the day-window/venue/coordinate rules.
      .send({ upcoming: [{ concert_date: '2005-01-01', venue: 'Somewhere Else', city: 'Elsewhere' }] });

    expect(res.status).toBe(200);
    expect(prisma.concertAttendance.findMany).toHaveBeenCalledWith({
      where: { concert_id: { in: [800] } },
      select: { id: true },
    });
    // Names the attendance id (950), not the orphaned concert id (800).
    expect(prisma.concertMedia.findMany).toHaveBeenCalledWith({
      where: { attendance_id: { in: [950] } },
      select: { rel_path: true, sha256: true },
    });
  });

  it('holds a followed show back from the delete and marks its follows', async () => {
    prisma.concert.findMany.mockReset();
    prisma.concert.findMany
      .mockResolvedValueOnce([staleDbConcert, { ...staleDbConcert, id: 801 }])
      .mockResolvedValueOnce([{ id: 800 }, { id: 801 }]);
    prisma.concertFollow.findMany.mockResolvedValue([{ concert_id: 800 }, { concert_id: 800 }]);

    const res = await request(app)
      .post('/bands/5/reconcile')
      .set(...authHeader({ role: 'SYSTEM' }))
      .send({ upcoming: [{ concert_date: '2005-01-01', venue: 'Somewhere Else', city: 'Elsewhere' }] });

    expect(res.status).toBe(200);
    // Both count as removed, as far as the caller is concerned.
    expect(res.body.stale_removed).toBe(2);
    expect(prisma.concert.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [801] } } });
    expect(prisma.concertFollow.updateMany).toHaveBeenCalledWith({
      where: { concert_id: { in: [800] } }, data: { told_state: 'unlisted' },
    });
    // The rows are locked before the follows are read, or a follow committed in
    // between goes with the cascade.
    const [lock] = prisma.$queryRaw.mock.calls[0];
    expect(lock.sql).toMatch(/FOR UPDATE/);
    expect(prisma.$queryRaw.mock.invocationCallOrder[0])
      .toBeLessThan(prisma.concertFollow.findMany.mock.invocationCallOrder[0]);
  });
});

describe('POST /bands/:bandId/reconcile refuses to gut a schedule (THO-977)', () => {
  // Distinct, far-apart venues, cities and coordinates so a fresh show can
  // never match one of these by the date/venue/coordinate rules by accident.
  const tho977FutureConcerts = (n) => Array.from({ length: n }, (_, i) => ({
    id: 900 + i,
    event_id: 'tho977-' + i,
    concert_date: new Date(Date.UTC(2030, 5, 1 + i, 20)),
    venue: 'Tho977 Venue ' + String.fromCharCode(65 + i).repeat(6),
    city: 'Tho977 City ' + String.fromCharCode(75 + i).repeat(6),
    latitude: String(10 + i * 5),
    longitude: String(10 + i * 10),
    festival: false,
    bands: [{ band_rel: { id: 3, name: 'Support Act', songkick_url: null, bandsintown_url: null } }],
  }));
  const tho977Send = (upcoming) => request(app)
    .post('/bands/5/reconcile')
    .set(...authHeader({ role: 'SYSTEM' }))
    .send({ upcoming });

  it('removes nothing when a one-show scrape would unlink nine of ten future shows, and says why', async () => {
    prisma.concert.findMany.mockResolvedValueOnce(tho977FutureConcerts(10));

    const res = await tho977Send([{ event_id: 'tho977-0', concert_date: '2030-06-01' }]);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      stale_removed: 0, resync_bands: [], skipped: true, reason: 'too_many_stale',
      stale_found: 9, future_total: 10,
    });
    expect(prisma.concertBandReference.deleteMany).not.toHaveBeenCalled();
    expect(prisma.concert.deleteMany).not.toHaveBeenCalled();
    expect(prisma.concertAttendance.deleteMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('still removes stale shows when exactly half the schedule is missing', async () => {
    const all = tho977FutureConcerts(10);
    prisma.concert.findMany
      .mockResolvedValueOnce(all)
      .mockResolvedValueOnce(all.slice(5).map((c) => ({ id: c.id }))); // the orphans query
    prisma.concertBandReference.deleteMany.mockResolvedValue({ count: 5 });
    prisma.concertAttendance.findMany.mockResolvedValue([]);
    prisma.concertMedia.findMany.mockResolvedValue([]);
    prisma.concertAttendance.deleteMany.mockResolvedValue({ count: 0 });
    prisma.concert.deleteMany.mockResolvedValue({ count: 5 });

    const res = await tho977Send(all.slice(0, 5).map((c) => ({ event_id: c.event_id })));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ stale_removed: 5, resync_bands: [{ id: 3, name: 'Support Act', songkick_url: null, bandsintown_url: null }] });
    expect(prisma.concertBandReference.deleteMany).toHaveBeenCalledWith({
      where: { concert: { in: [905, 906, 907, 908, 909] }, band: 5 },
    });
  });

  it('still removes the only future show of a band with fewer than three', async () => {
    const [only] = tho977FutureConcerts(1);
    prisma.concert.findMany
      .mockResolvedValueOnce([only])
      .mockResolvedValueOnce([{ id: only.id }]);
    prisma.concertBandReference.deleteMany.mockResolvedValue({ count: 1 });
    prisma.concertAttendance.findMany.mockResolvedValue([]);
    prisma.concertMedia.findMany.mockResolvedValue([]);
    prisma.concertAttendance.deleteMany.mockResolvedValue({ count: 0 });
    prisma.concert.deleteMany.mockResolvedValue({ count: 1 });

    const res = await tho977Send([{ concert_date: '2005-01-01', venue: 'Somewhere Else', city: 'Elsewhere' }]);

    expect(res.status).toBe(200);
    expect(res.body.stale_removed).toBe(1);
    expect(prisma.concert.deleteMany).toHaveBeenCalled();
  });
});

describe('a sync the Python service turns away', () => {
  // The failure this pins: the sync service began requiring SCRAPER_TOKEN, this
  // API was never given one, and every admin sync answered a 500 whose body was
  // axios's "Request failed with status code 401" — a status the admin's own
  // login had nothing to do with, naming nothing to go and fix.
  //
  // Served by a real socket rather than a stubbed client: the routers require
  // pythonService through CommonJS, so vi.mock cannot reach it for the same
  // reason installFakePrisma exists.
  let server;

  beforeAll(async () => {
    const { createServer } = await import('node:http');
    server = createServer((_req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ detail: 'Unauthorized' }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    process.env.PYTHON_SERVICE_URL = `http://127.0.0.1:${server.address().port}`;
    delete process.env.PYTHON_SERVICE_FALLBACK_URL;
  });

  afterAll(() => new Promise((resolve) => server.close(resolve)));

  for (const path of ['/bands/sync-all', '/sync-weather', '/bands/sync-setlists']) {
    it(`answers ${path} with a bad gateway naming the shared secret`, async () => {
      const res = await request(app).post(path).set(...authHeader({ role: 'ADMIN' }));

      expect(res.status).toBe(502);
      expect(res.body.error).toMatch(/SCRAPER_TOKEN/);
      expect(res.body.error).not.toMatch(/Request failed with status/);
    });
  }

  it('reports a rejected single-band sync the same way', async () => {
    // Same laundering, on the route an admin reaches from one band's page
    // rather than from the sync panel.
    prisma.band.findUnique.mockResolvedValue({
      id: 1, name: 'Opeth', songkick_url: 'sk', bandsintown_url: null,
    });

    const res = await request(app).post('/bands/1/sync-concerts').set(...authHeader({ role: 'ADMIN' }));

    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/SCRAPER_TOKEN/);
  });
});

describe('POST /bands/:bandId/sync-concerts body (THO-680)', () => {
  // The scraper treats `initial: true` as "this band was only just added, keep
  // its first sync quiet". The admin button re-syncs a band that already
  // exists, so sending it there would silence the alerts the flag exists to
  // protect. Captured off a real socket for the same reason as the block above.
  let tho680Server;
  let tho680Bodies;

  beforeAll(async () => {
    const { createServer } = await import('node:http');
    tho680Server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        tho680Bodies.push({ url: req.url, body: JSON.parse(raw || '{}') });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'queued' }));
      });
    });
    await new Promise((resolve) => tho680Server.listen(0, '127.0.0.1', resolve));
    process.env.PYTHON_SERVICE_URL = `http://127.0.0.1:${tho680Server.address().port}`;
    delete process.env.PYTHON_SERVICE_FALLBACK_URL;
  });

  afterAll(() => new Promise((resolve) => tho680Server.close(resolve)));

  beforeEach(() => { tho680Bodies = []; });

  it('does not send initial when an admin re-syncs an existing band', async () => {
    prisma.band.findUnique.mockResolvedValue({
      id: 1, name: 'Opeth', songkick_url: 'sk', bandsintown_url: null,
    });

    const res = await request(app).post('/bands/1/sync-concerts').set(...authHeader({ role: 'ADMIN' }));

    expect(res.status).toBe(200);
    expect(tho680Bodies).toHaveLength(1);
    expect(tho680Bodies[0].url).toBe('/sync/1');
    expect(tho680Bodies[0].body).toEqual({ songkick_url: 'sk', bandsintown_url: null, band_name: 'Opeth' });
    expect(tho680Bodies[0].body).not.toHaveProperty('initial');
  });
});

describe('GET /bands/recommended', () => {
  const require = createRequire(import.meta.url);
  const spotify = require('../../utils/spotify.js');
  const tidal = require('../../utils/tidal.js');
  const artist = (id, name) => ({ id, name, images: [{ url: `https://i/${id}` }], external_urls: { spotify: `https://open/${id}` } });
  const connected = (...providers) => prisma.oAuth.findMany.mockResolvedValue(
    providers.map((provider) => ({ provider, provider_user_id: `${provider}-acct`, scope: null })),
  );
  // A row whose stored grant is spelled out, for the scope-decides cases.
  const connectedWith = (provider, scope) => prisma.oAuth.findMany.mockResolvedValue(
    [{ provider, provider_user_id: `${provider}-acct`, scope }],
  );

  beforeEach(() => {
    prisma.wishlistBandReference.findMany.mockResolvedValue([]);
    vi.spyOn(spotify, 'getValidToken').mockResolvedValue('tok');
    vi.spyOn(tidal, 'getValidToken').mockResolvedValue('tok');
  });

  it('drops the artists already on your wishlist, by Spotify id or by name', async () => {
    connected('spotify');
    vi.spyOn(spotify, 'topArtists').mockResolvedValue([artist('a', 'Opeth'), artist('b', 'Spiritbox'), artist('c', 'The Ocean')]);
    prisma.wishlistBandReference.findMany.mockResolvedValue([
      { band_rel: { name: 'Opeth', spotify_id: null } },
      { band_rel: { name: 'Something Else', spotify_id: 'c' } },
    ]);

    const res = await request(app).get('/bands/recommended').set(...authHeader());

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      artists: [{ id: 'b', name: 'Spiritbox', image: 'https://i/b', spotifyUrl: 'https://open/b', service: 'spotify' }],
      reconnect: [],
    });
  });

  it('adds Tidal favourites after Spotify, once each, with the account id from the connection', async () => {
    connected('tidal', 'spotify');
    vi.spyOn(spotify, 'topArtists').mockResolvedValue([artist('a', 'Opeth')]);
    vi.spyOn(tidal, 'favouriteArtists').mockResolvedValue([{ id: '9', name: 'OPETH' }, { id: '8', name: 'Leprous' }]);

    const res = await request(app).get('/bands/recommended').set(...authHeader());

    expect(tidal.favouriteArtists).toHaveBeenCalledWith('tok', 'tidal-acct');
    expect(res.body.artists.map((a) => [a.id, a.service])).toEqual([['a', 'spotify'], ['tidal:8', 'tidal']]);
  });

  it('names the service to reconnect when its connection predates the listening scope, and still answers the other', async () => {
    connected('spotify', 'tidal');
    vi.spyOn(spotify, 'topArtists').mockResolvedValue([artist('a', 'Opeth')]);
    vi.spyOn(tidal, 'favouriteArtists').mockRejectedValue({ response: { status: 403 } });

    const res = await request(app).get('/bands/recommended').set(...authHeader());

    expect(res.status).toBe(200);
    expect(res.body.artists).toHaveLength(1);
    expect(res.body.reconnect).toEqual(['tidal']);
  });

  it('adds the artists you follow after your top ones on a grant that includes user-follow-read', async () => {
    connectedWith('spotify', 'playlist-modify-private user-top-read user-follow-read');
    vi.spyOn(spotify, 'topArtists').mockResolvedValue([artist('a', 'Opeth')]);
    vi.spyOn(spotify, 'followedArtists').mockResolvedValue([artist('a', 'Opeth'), artist('d', 'Gojira')]);

    const res = await request(app).get('/bands/recommended').set(...authHeader());

    expect(res.body.artists.map((a) => a.id)).toEqual(['a', 'd']);
    expect(res.body.reconnect).toEqual([]);
  });

  it('keeps answering with top artists on a grant from before user-follow-read, without asking for a reconnect', async () => {
    // Connections made between the two scope changes have top artists but not
    // follows. Sending them back through consent for the smaller half of the
    // list would read as broken; they get follows whenever they next connect.
    connectedWith('spotify', 'playlist-modify-private user-top-read');
    vi.spyOn(spotify, 'topArtists').mockResolvedValue([artist('a', 'Opeth')]);
    const followed = vi.spyOn(spotify, 'followedArtists');

    const res = await request(app).get('/bands/recommended').set(...authHeader());

    expect(followed).not.toHaveBeenCalled();
    expect(res.body).toMatchObject({ artists: [{ id: 'a' }], reconnect: [] });
  });

  it('asks for a reconnect from the stored grant alone when it lacks the listening scope, spending no request', async () => {
    connectedWith('spotify', 'playlist-modify-private');
    const top = vi.spyOn(spotify, 'topArtists');

    const res = await request(app).get('/bands/recommended').set(...authHeader());

    expect(top).not.toHaveBeenCalled();
    expect(spotify.getValidToken).not.toHaveBeenCalled();
    expect(res.body).toEqual({ artists: [], reconnect: ['spotify'] });
  });

  it('asks for a reconnect when the refresh token no longer works, rather than a 500', async () => {
    connected('spotify');
    spotify.getValidToken.mockRejectedValue(new spotify.SpotifyAuthError('Spotify connection is no longer valid'));

    const res = await request(app).get('/bands/recommended').set(...authHeader());

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ artists: [], reconnect: ['spotify'] });
  });

  it('answers 502 when the service is down, rather than an empty list pretending nothing matched', async () => {
    connected('spotify');
    vi.spyOn(spotify, 'topArtists').mockRejectedValue({ response: { status: 503, data: 'down' } });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await request(app).get('/bands/recommended').set(...authHeader());

    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/Spotify/);
  });

  it('reads only the caller\'s own connections and wishlist, and never returns a token', async () => {
    connected('spotify');
    vi.spyOn(spotify, 'topArtists').mockResolvedValue([artist('a', 'Opeth')]);

    const res = await request(app).get('/bands/recommended').set(...authHeader({ id: 'user-1' }));

    expect(prisma.oAuth.findMany.mock.calls[0][0].where.user).toBe('user-1');
    expect(prisma.oAuth.findMany.mock.calls[0][0].select).not.toHaveProperty('access_token');
    expect(prisma.wishlistBandReference.findMany.mock.calls[0][0].where).toEqual({ wishlist_rel: { user_id: 'user-1' } });
    expect(JSON.stringify(res.body)).not.toContain('tok');
  });

  it('asks for a connection when there is none', async () => {
    connected();

    const res = await request(app).get('/bands/recommended').set(...authHeader());

    expect(res.status).toBe(409);
    expect(res.body.reconnect).toBe(true);
    expect(spotify.getValidToken).not.toHaveBeenCalled();
  });
});

// THO-976: the stored url is what the scraper is sent to, so the admin edit
// checks the host, not whether the text mentions the site.
describe('PATCH /bands/:bandId source urls (THO-976)', () => {
  const patchBandTho976 = (body) =>
    request(app).patch('/bands/7').set(...authHeader({ role: 'ADMIN' })).send(body);

  it('refuses a songkick url on another host and writes nothing', async () => {
    const res = await patchBandTho976({ songkick_url: 'https://attacker.example/songkick.com/x' });
    expect(res.status).toBe(400);
    expect(res.body.errors[0].msg).toBe('songkick_url must be an https songkick.com URL');
    expect(prisma.band.update).not.toHaveBeenCalled();
  });

  it('refuses a plain-http bandsintown url', async () => {
    const res = await patchBandTho976({ bandsintown_url: 'http://www.bandsintown.com/a/456-x' });
    expect(res.status).toBe(400);
    expect(res.body.errors[0].msg).toBe('bandsintown_url must be an https bandsintown.com URL');
    expect(prisma.band.update).not.toHaveBeenCalled();
  });

  it('stores the cleaned https url, without query, hash or trailing slash', async () => {
    prisma.band.update.mockResolvedValue({ id: 7 });
    const res = await patchBandTho976({
      songkick_url: 'https://WWW.Songkick.com/artists/123-x/?utm=1#top',
      bandsintown_url: 'https://www.bandsintown.com/a/456-x',
    });
    expect(res.status).toBe(200);
    expect(prisma.band.update.mock.calls[0][0].data).toEqual({
      songkick_url: 'https://www.songkick.com/artists/123-x',
      bandsintown_url: 'https://www.bandsintown.com/a/456-x',
    });
  });

  it('clears a url sent as null or an empty string', async () => {
    prisma.band.update.mockResolvedValue({ id: 7 });
    const res = await patchBandTho976({ songkick_url: null, bandsintown_url: '' });
    expect(res.status).toBe(200);
    expect(prisma.band.update.mock.calls[0][0].data).toEqual({ songkick_url: null, bandsintown_url: null });
  });
});

describe('PATCH /bands/setlists/bulk with a null setlist (THO-1096)', () => {
  // python-crohn sends { id, setlist: null } for a band setlist.fm has nothing
  // for. A plain null into a Json? column is stored by Prisma 6 as the JSON
  // value null, not SQL NULL, so every `setlist: { equals: Prisma.DbNull }`
  // check (setlist-pending, the health panel's "no setlist" count) missed the
  // band and the health panel counted it as a stale setlist instead.
  const requireTho1096 = createRequire(import.meta.url);
  const { Prisma: PrismaTho1096 } = requireTho1096('@prisma/client');
  const bulkSetlistsTho1096 = (body) => request(app)
    .patch('/bands/setlists/bulk')
    .set(...authHeader({ id: 'scraper', role: 'SYSTEM' }))
    .send(body);

  it('stores a null setlist as SQL NULL and a real one as it came', async () => {
    prisma.band.updateMany = vi.fn(async () => ({ count: 1 }));
    const songs = { songs: ['Flying Whales'], url: 'https://www.setlist.fm/x' };

    // An entry with no setlist key leaves the stored setlist alone, as before:
    // only an explicit null clears it.
    const res = await bulkSetlistsTho1096([{ id: 1, setlist: null }, { id: 2, setlist: songs }, { id: 3 }]);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, updated: 3 });
    const data = prisma.band.updateMany.mock.calls.map(([arg]) => [arg.where.id, arg.data.setlist]);
    expect(data).toEqual([[1, PrismaTho1096.DbNull], [2, songs], [3, undefined]]);
    // toEqual cannot tell DbNull from JsonNull (both have no own properties),
    // and JsonNull is the very value this fix stops writing.
    expect(data[0][1]).toBe(PrismaTho1096.DbNull);
  });
});

describe('GET /bands/setlist-pending across runs three days apart (THO-1315)', () => {
  // python-crohn asks every third day and stores everything in one PATCH at the
  // end of the run. With a 3 day limit the rows were minutes too young at the
  // next run and were skipped, so setlists refreshed about every sixth day.
  const sysTho1315 = () => authHeader({ id: 'sys', role: 'SYSTEM' });

  function seedBandTho1315(stamp) {
    const row = { id: 1, setlist_updated_at: stamp };
    prisma.band.findMany = vi.fn(async ({ where }) => {
      const threshold = where.OR[1].setlist_updated_at.lt;
      return row.setlist_updated_at < threshold ? [{ id: 1 }] : [];
    });
    prisma.band.updateMany = vi.fn(async ({ data }) => {
      row.setlist_updated_at = data.setlist_updated_at;
      return { count: 1 };
    });
    return row;
  }

  // Not all timers: faking them all can hang supertest.
  afterEach(() => { vi.useRealTimers(); });

  it('has a band due at every run, though the last one stored it minutes after it asked', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    seedBandTho1315(new Date('2027-01-01T04:02:00Z'));
    const due = [];
    for (const day of ['04', '07', '10', '13', '16']) {
      vi.setSystemTime(new Date(`2027-01-${day}T04:00:00Z`));
      const { body } = await request(app).get('/bands/setlist-pending').set(...sysTho1315());
      if (body.length) {
        vi.setSystemTime(new Date(`2027-01-${day}T04:02:00Z`));
        await request(app).patch('/bands/setlists/bulk').set(...sysTho1315()).send([{ id: 1, setlist: { songs: [] } }]);
      }
      due.push(body.length === 1);
    }
    expect(due).toEqual([true, true, true, true, true]);
  });

  it('leaves a band fetched the day before alone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-04T04:00:00Z'));
    seedBandTho1315(new Date('2027-01-03T04:00:00Z'));
    const { body } = await request(app).get('/bands/setlist-pending').set(...sysTho1315());
    expect(body).toEqual([]);
  });
});
