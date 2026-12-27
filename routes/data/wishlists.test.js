import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createRequire } from 'node:module';
import { buildApp, authHeader, installFakePrisma, routeManifest } from '../../test/routeApp.js';

const model = () => ({
  findMany: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), count: vi.fn(),
  create: vi.fn(), createMany: vi.fn(), update: vi.fn(), updateMany: vi.fn(),
  delete: vi.fn(), deleteMany: vi.fn(), upsert: vi.fn(), groupBy: vi.fn(),
});

// Seeded before the router is imported — see installFakePrisma for why this is
// a global rather than a vi.mock.
const prisma = installFakePrisma({
  wishlist: model(),
  wishlistBandReference: model(),
  band: model(),
  concert: model(),
  concertBandReference: model(),
  concertAttendance: model(),
  concertMedia: model(),
  attendanceMissedBand: model(),
  city: model(),
  notificationSubscription: model(),
  concertDelivery: model(),
  mediaAlbumShareLink: model(),
  $queryRaw: vi.fn(async () => []),
  $transaction: vi.fn(async (arg) => (typeof arg === 'function' ? arg(prisma) : Promise.all(arg))),
});

const { default: router } = await import('./wishlists.js');
const app = buildApp(router);

beforeEach(() => { vi.clearAllMocks(); });

/**
 * The full routing surface of this file, in registration order.
 *
 * Here for the same reason as the one in bands.test.js: it is the safety net
 * that makes splitting a 1473-line router into several files a mechanical
 * change rather than a leap. See that file for the reasoning on the counts.
 */
const EXPECTED_ROUTES = [
  // No limiter: it shared the 10-a-minute budget for adding and removing
  // bands, and the app reads it on every load.
  'GET /wishlists [3]',
  'GET /wishlists/raw [3]',
  'GET /wishlists/bands [3]',
  'GET /wishlists/:id/new [4]',
  // THO-802: acknowledging what a peeking GET /new showed.
  'POST /wishlists/:id/new/seen [5]',
  'GET /wishlists/:id/recent-concerts [4]',
  'GET /wishlists/:id [4]',
  'PATCH /weather/bulk [3]',
  'PATCH /wishlists/:id/bands/:bandId [6]',
  'POST /wishlists [6]',
  'PUT /wishlists/:id [7]',
  // THO-1110: the owner swaps or drops a leaked webhook without an admin.
  'PUT /wishlists/:id/discord-webhook [6]',
  'POST /wishlists/:id/bands [8]',
  'DELETE /wishlists/:id/bands/:bandId [6]',
  'DELETE /wishlists/:id [5]',
  'POST /wishlists/notify [4]',
  'GET /wishlists/:id/calendar-token [4]',
  'POST /wishlists/:id/calendar-token [4]',
  'DELETE /wishlists/:id/calendar-token [4]',
  'GET /wishlists/:id/attendance [4]',
  // THO-967: one card's setlists, read when it is opened.
  'GET /wishlists/:id/attendance/setlists [4]',
  'POST /wishlists/:id/attendance [6]',
  'DELETE /wishlists/:id/attendance/:concertId [5]',
  'PUT /wishlists/:id/attendance/missed [8]',
  // One more than it was: the setlist.fm budget it shares with the band routes.
  'POST /wishlists/:id/attendance/from-setlist [7]',
  // THO-823: the night's notes and rating, and moving it to the right show
  // (one more than its validators for the setlist.fm budget).
  'PATCH /wishlists/:id/attendance/:concertId [7]',
  'POST /wishlists/:id/attendance/:concertId/move [9]',
  'GET /wishlists/:id/weekly [6]',
  // One more for its own limiter: a post goes to Discord, which has its own.
  'POST /wishlists/:id/weekly/discord [7]',
  'GET /wishlists/:id/festivals [4]',
];

describe('the routing surface', () => {
  it('registers exactly the routes it did before, in the same order', () => {
    expect(routeManifest(router)).toEqual(EXPECTED_ROUTES);
  });

  it('keeps /wishlists/raw ahead of /wishlists/:id', () => {
    // Both match GET /wishlists/raw. Registered the other way round, "raw" is
    // read as an id and the route becomes unreachable — the kind of thing that
    // only shows up when someone reorders the file.
    const manifest = routeManifest(router);
    expect(manifest.indexOf('GET /wishlists/raw [3]'))
      .toBeLessThan(manifest.indexOf('GET /wishlists/:id [4]'));
  });

  it('keeps /wishlists/bands ahead of /wishlists/:id', () => {
    // Same trap as /wishlists/raw, with a sharper edge: /wishlists/:id validates
    // the id as an integer, so registered the other way round this does not fall
    // through to the right handler — it answers 400 for every caller.
    const manifest = routeManifest(router);
    expect(manifest.indexOf('GET /wishlists/bands [3]'))
      .toBeLessThan(manifest.indexOf('GET /wishlists/:id [4]'));
  });
});

describe('auth', () => {
  it('turns away an unauthenticated read of a wishlist', async () => {
    const res = await request(app).get('/wishlists');
    expect(res.status).toBe(401);
  });

  it('turns away an unauthenticated write', async () => {
    const res = await request(app).post('/wishlists').send({ name: 'Mine' });
    expect(res.status).toBe(401);
  });

  it('turns away a non-system caller from the bulk weather write', async () => {
    const res = await request(app).patch('/weather/bulk').set(...authHeader({ role: 'USER' })).send({});
    expect(res.status).toBe(403);
  });
});

describe('a wishlist that is someone else\'s', () => {
  // Every route that names a wishlist by id asks ownWishlist, and each one used
  // to spell the check out for itself. This walks all of them, so a route that
  // stops asking fails here rather than quietly serving a stranger's list.
  const user = authHeader({ id: 'user-1', role: 'USER' });
  const admin = authHeader({ id: 'user-1', role: 'ADMIN' });
  const routes = [
    ['get', '/wishlists/7', user],
    ['get', '/wishlists/7/new', user],
    ['get', '/wishlists/7/recent-concerts', user],
    ['get', '/wishlists/7/attendance', user],
    ['get', '/wishlists/7/attendance/setlists?concert_ids=1', user],
    ['post', '/wishlists/7/attendance', user, { concert_id: 1 }],
    ['delete', '/wishlists/7/attendance/1', user],
    ['put', '/wishlists/7/attendance/missed', user, { attendance_ids: [1], band_id: 1, missed: true }],
    ['post', '/wishlists/7/attendance/from-setlist', user, { setlistfm_id: '63de4613', band_id: 1 }],
    ['patch', '/wishlists/7/attendance/1', user, { rating: 4 }],
    ['post', '/wishlists/7/attendance/1/move', user, { concert_id: 2 }],
    ['patch', '/wishlists/7/bands/1', user, { tier: 'LOVE' }],
    ['put', '/wishlists/7', admin, { name: 'Mine now' }],
    ['post', '/wishlists/7/bands', user, { name: 'Gojira' }],
    ['delete', '/wishlists/7/bands/1', user],
    ['delete', '/wishlists/7', admin],
    ['get', '/wishlists/7/calendar-token', user],
    ['post', '/wishlists/7/calendar-token', user],
    ['delete', '/wishlists/7/calendar-token', user],
    ['get', '/wishlists/7/weekly', user],
    ['post', '/wishlists/7/weekly/discord', user],
    ['get', '/wishlists/7/festivals', user],
  ];

  beforeEach(() => {
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-2', bands: [] });
  });

  // The writes share one limiter of ten a minute per IP (see ./shared.js), and
  // this sweep spends it. Handed back so the tests after it are not refused
  // for what these did.
  afterAll(async () => {
    const { rateLimit } = createRequire(import.meta.url)('./wishlists/shared.js');
    const { sendLimit } = createRequire(import.meta.url)('./wishlists/recap.js');
    for (const ip of ['::ffff:127.0.0.1', '127.0.0.1', '::1']) {
      await rateLimit.resetKey(ip);
      await sendLimit.resetKey(ip);
    }
  });

  it.each(routes)('%s %s answers 403 and goes no further', async (method, path, auth, body) => {
    const res = await request(app)[method](path).set(...auth).send(body ?? {});

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'That wishlist is not yours.' });
    expect(prisma.wishlist.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 7 } }));
    for (const table of ['wishlistBandReference', 'concertAttendance', 'concert', 'band']) {
      for (const fn of ['findMany', 'findFirst', 'create', 'update', 'upsert', 'delete', 'deleteMany']) {
        expect(prisma[table][fn]).not.toHaveBeenCalled();
      }
    }
  });

  it('lets an admin read it whole, which is the one exception', async () => {
    prisma.band.findMany.mockResolvedValue([]);
    prisma.concertAttendance.findMany.mockResolvedValue([]);

    const res = await request(app).get('/wishlists/7').set(...admin);

    expect(res.status).toBe(200);
  });

  it('answers 404 in the same words everywhere when there is no such wishlist', async () => {
    prisma.wishlist.findUnique.mockResolvedValue(null);

    for (const [method, path, auth, body] of routes) {
      const res = await request(app)[method](path).set(...auth).send(body ?? {});
      expect([path, res.status, res.body]).toEqual([path, 404, { error: 'Wishlist not found.' }]);
    }
  });
});

describe('PATCH /wishlists/:id/bands/:bandId', () => {
  it('answers 404 for a band that is not on the list, rather than 500', async () => {
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1' });
    prisma.wishlistBandReference.update.mockRejectedValue(Object.assign(new Error('not found'), { code: 'P2025' }));

    const res = await request(app).patch('/wishlists/7/bands/99').set(...authHeader({ id: 'user-1' })).send({ tier: 'LOVE' });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'That band is not on this wishlist.' });
  });
});

describe('GET /wishlists', () => {
  it('is not counted against adding and removing bands', async () => {
    // It shared their 10-a-minute limiter. The app reads it on every load, so
    // a few bands added and a reload or two came back 429, and the app sat
    // empty with no wishlist to show.
    prisma.wishlist.findMany.mockResolvedValue([{ id: 7, user_id: 'user-1', bands: [] }]);

    for (let i = 0; i < 12; i++) {
      // eslint-disable-next-line no-await-in-loop
      const res = await request(app).get('/wishlists').set(...authHeader({ id: 'user-1' }));
      expect(res.status).toBe(200);
    }
  });
});

describe('GET /wishlists/bands', () => {
  const REFS = [
    { tier: 'LOVE', band_rel: { id: 1, name: 'Opeth', MBID: 'c14b4180-dc87-481e-b17a-64e4150f90f6' } },
    { tier: 'FOLLOW', band_rel: { id: 2, name: 'Tool', MBID: null } },
  ];

  it('turns away an unauthenticated caller', async () => {
    const res = await request(app).get('/wishlists/bands');
    expect(res.status).toBe(401);
  });

  it('answers with the caller’s own bands, flattened to id, name, tier and MBID', async () => {
    // The MBID is for the band page's Similar tab, which tells an artist you
    // follow by it. Without it here, that page loaded the whole wishlist.
    prisma.wishlistBandReference.findMany.mockResolvedValue(REFS);

    const res = await request(app).get('/wishlists/bands').set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      { id: 1, name: 'Opeth', tier: 'LOVE', mbid: 'c14b4180-dc87-481e-b17a-64e4150f90f6' },
      { id: 2, name: 'Tool', tier: 'FOLLOW', mbid: null },
    ]);
  });

  it('scopes the query to the caller, not to a wishlist id in the path', async () => {
    // There is no id in this route on purpose — Wishlist.user_id is unique, so
    // the token is the only thing that should decide whose bands come back. A
    // filter built any other way is how one account reads another's.
    prisma.wishlistBandReference.findMany.mockResolvedValue([]);

    await request(app).get('/wishlists/bands').set(...authHeader({ id: 'user-2' }));

    const [{ where }] = prisma.wishlistBandReference.findMany.mock.calls[0];
    expect(where).toEqual({ wishlist_rel: { user_id: 'user-2' } });
  });

  it('answers with an empty list for a user who has no wishlist yet', async () => {
    prisma.wishlistBandReference.findMany.mockResolvedValue([]);

    const res = await request(app).get('/wishlists/bands').set(...authHeader({ id: 'user-3' }));

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  it('does not read concerts, which is the whole point of the route', async () => {
    // The band overview used to get this list from GET /wishlists/:id, which
    // loads every band's full concert history to hand back a set of ids.
    prisma.wishlistBandReference.findMany.mockResolvedValue(REFS);

    await request(app).get('/wishlists/bands').set(...authHeader({ id: 'user-1' }));

    expect(prisma.concert.findMany).not.toHaveBeenCalled();
    expect(prisma.band.findMany).not.toHaveBeenCalled();
  });
});

describe('POST /wishlists/notify', () => {
  it('refuses a webhook that is not a Discord one', async () => {
    // The server POSTs to whatever URL this holds, so anything but Discord's
    // own host is an SSRF vector aimed at the network the API sits in.
    const res = await request(app)
      .post('/wishlists/notify')
      .set(...authHeader({ role: 'ADMIN' }))
      .send({ discord_webhook: 'http://169.254.169.254/latest/meta-data/' });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });
});

describe('the handlers actually run', () => {
  // The manifest above proves a route is registered; it says nothing about
  // whether the handler can execute. Splitting the file dropped a top-level
  // helper that two of these handlers call, and every routing and auth test
  // still passed while both endpoints returned 500 to real traffic. These
  // exercise the bodies.
  const WISHLIST = {
    id: 7,
    user_id: 'user-1',
    name: 'My Wishlist',
    bands: [{ band_id: 1, tier: 'LOVE', band_rel: { id: 1, name: 'Opeth' } }],
  };

  beforeEach(() => {
    prisma.wishlist.findUnique.mockResolvedValue(WISHLIST);
    prisma.wishlist.findMany.mockResolvedValue([WISHLIST]);
    prisma.band.findMany.mockResolvedValue([
      { id: 1, name: 'Opeth', concerts: [] },
    ]);
    prisma.concertAttendance.findMany.mockResolvedValue([]);
    prisma.concert.findMany.mockResolvedValue([]);
    prisma.concertBandReference.findMany.mockResolvedValue([]);
  });

  it('serves a single wishlist', async () => {
    const res = await request(app)
      .get('/wishlists/7')
      .query({ start_date: '2026-09-01', end_date: '2026-09-30' })
      .set(...authHeader({ id: 'user-1' }));
    expect(res.status).toBe(200);
  });

  it('serves a single wishlist with no date range', async () => {
    const res = await request(app).get('/wishlists/7').set(...authHeader({ id: 'user-1' }));
    expect(res.status).toBe(200);
  });

  it('serves the raw wishlist list', async () => {
    // SYSTEM-only: it is what the Python scoring service reads.
    const res = await request(app).get('/wishlists/raw').set(...authHeader({ role: 'SYSTEM' }));
    expect(res.status).toBe(200);
  });

  it('serves the wishlist list', async () => {
    const res = await request(app).get('/wishlists').set(...authHeader({ id: 'user-1' }));
    expect(res.status).toBe(200);
  });
});

describe('GET /wishlists/:id setlist placement', () => {
  // A band's setlist belongs to the band, not to each of its concerts, but the
  // payload attached a copy to every band on every concert. On the live data
  // that was 85 distinct setlists sent as 1532 copies — 1.1MB of a 2MB
  // response. It is sent once in `bands` and looked up by id on the client.
  const SETLIST = { songs: [{ name: 'Ghost of Perdition', tape: false }], tour: 'Tour' };
  const OPETH = { id: 1, name: 'Opeth', setlist: SETLIST, MBID: null, songkick_url: null, bandsintown_url: null };

  // The route reads bands twice since THO-965: once for the concerts, then
  // once more for the setlists of only the bands with a show in the response.
  // Each wishlist band here stores SETLIST, which that second read hands back.
  const setlistPlacementBandsTho965 = (concertRows) => {
    prisma.band.findMany.mockImplementation(async ({ where, select }) => (select.setlist
      ? where.id.in.map((id) => ({ id, setlist: SETLIST }))
      : concertRows));
  };

  const concert = (id, date, city = 'Stockholm', venue = 'Slakthuset') => ({
    concert_rel: {
      id, event_id: `e${id}`, name: null, city, country: 'SE',
      venue, concert_date: new Date(date), metadata: null,
      latitude: '59.3', longitude: '18.0', on_sale: true, ticket_sale_start: null,
      price_min: null, price_max: null, price_currency: null, sold_out: false,
      festival: false, source: 'songkick', url: null, weather: null, reachable: null,
      city_rel: null,
      bands: [{ band_rel: OPETH }],
    },
  });

  beforeEach(() => {
    prisma.wishlist.findUnique.mockResolvedValue({
      id: 7, user_id: 'user-1', name: 'My Wishlist',
      bands: [{ band_id: 1, tier: 'LOVE', band_rel: OPETH }],
    });
    // Two concerts for the same band: the duplication this guards against only
    // shows up once a band plays more than one date.
    setlistPlacementBandsTho965([
      // Different nights and cities, or deduplicateConcerts folds them into one
      // and the duplication under test cannot show up.
      { id: 1, name: 'Opeth', concerts: [
        concert(10, '2026-09-10'),
        concert(11, '2026-10-02', 'Gothenburg', 'Pustervik'),
      ] },
    ]);
    prisma.concertAttendance.findMany.mockResolvedValue([]);
  });

  it('sends each setlist once, on the band', async () => {
    const res = await request(app).get('/wishlists/7').set(...authHeader({ id: 'user-1' }));
    expect(res.status).toBe(200);
    expect(res.body.bands).toHaveLength(1);
    expect(res.body.bands[0]).toMatchObject({ id: 1, setlist: SETLIST });
  });

  it('keeps a second night in one room that one of its sources lists too (THO-1359)', async () => {
    const firstNight = concert(10, '2026-09-10');
    const secondNight = concert(11, '2026-09-11');
    Object.assign(firstNight.concert_rel, { name: 'Opeth', sources: ['songkick', 'bandsintown'] });
    Object.assign(secondNight.concert_rel, { name: 'Opeth', source: 'bandsintown', sources: ['bandsintown'] });
    setlistPlacementBandsTho965([{ id: 1, name: 'Opeth', concerts: [firstNight, secondNight] }]);

    const res = await request(app).get('/wishlists/7').set(...authHeader({ id: 'user-1' }));

    expect(res.body.concerts.map((c) => c.id).sort()).toEqual([10, 11]);
    const withConcerts = prisma.band.findMany.mock.calls.map(([args]) => args.select.concerts).find(Boolean);
    expect(withConcerts.select.concert_rel.select.sources).toBe(true);
  });

  it('omits setlists for bands with no concerts in the response', async () => {
    // Sending every wishlist band's setlist regardless made a narrow date range
    // worse than before the dedup: on live data a one-week window was 122KB, of
    // which 87KB was setlists for bands playing nothing that week.
    prisma.wishlist.findUnique.mockResolvedValue({
      id: 7, user_id: 'user-1', name: 'My Wishlist',
      bands: [
        { band_id: 1, tier: 'LOVE', band_rel: OPETH },
        { band_id: 2, tier: 'LIKE', band_rel: { ...OPETH, id: 2, name: 'Tool' } },
      ],
    });
    // Band 2 is on the wishlist but plays nothing in range.
    setlistPlacementBandsTho965([
      { id: 1, name: 'Opeth', concerts: [concert(10, '2026-09-10')] },
      { id: 2, name: 'Tool', concerts: [] },
    ]);

    const res = await request(app).get('/wishlists/7').set(...authHeader({ id: 'user-1' }));
    const byId = new Map(res.body.bands.map((b) => [b.id, b]));
    expect(byId.get(1).setlist).toEqual(SETLIST);
    expect(byId.get(2).setlist).toBeNull();
    // Still listed, so tier and times_seen keep working.
    expect(byId.get(2)).toMatchObject({ id: 2, name: 'Tool', tier: 'LIKE' });
  });

  it('does not repeat the setlist on every concert', async () => {
    const res = await request(app).get('/wishlists/7').set(...authHeader({ id: 'user-1' }));
    expect(res.body.concerts).toHaveLength(2);
    for (const c of res.body.concerts) {
      expect(c.participating_bands[0]).toEqual({ id: 1, name: 'Opeth', tier: 'LOVE' });
      expect(c.participating_bands[0]).not.toHaveProperty('setlist');
    }
  });
});

describe('POST /wishlists/notify subscription delivery', () => {
  // Served by a real socket for the same reason bands.test.js does it: the
  // route requires axios through CommonJS, so vi.mock cannot reach it.
  let server;
  let received;
  // What each webhook answers, by path and how many posts it has had: 204
  // unless a test says otherwise.
  let answer;
  const hook = (path) => `http://127.0.0.1:${server.address().port}${path}`;

  beforeAll(async () => {
    const { createServer } = await import('node:http');
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        received.push({ path: req.url, body: JSON.parse(body || '{}') });
        const nth = received.filter((r) => r.path === req.url).length;
        res.writeHead(answer(req.url, nth));
        res.end();
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterAll(() => new Promise((resolve) => server.close(resolve)));

  const MINE = () => ({
    id: 7, user_id: 'user-1', discord_webhook: hook('/mine'),
    bands: [{ band_rel: { id: 1, name: 'Opeth', ticketmaster_id: null } }],
  });
  const THEIRS = () => ({
    id: 8, user_id: 'user-2', discord_webhook: hook('/theirs'),
    bands: [{ band_rel: { id: 9, name: 'Someone Elses Band', ticketmaster_id: null } }],
  });

  // Band 9 plays Stockholm, which is city_id 12. The row as the endpoint
  // re-reads it, so city_id is resolved and the lineup is whole. A new show:
  // every act on it is still owed its announcement.
  const link = (id, name, pending = true) => ({ id: 500 + id, notify_pending: pending, band_rel: { id, name } });
  const CONCERT = {
    id: 100, name: null, venue: 'Debaser', city: 'Stockholm', country: 'SE',
    concert_date: new Date('2026-11-02T19:00:00Z'), url: null, metadata: null,
    city_id: 12, bands: [link(9, 'Someone Elses Band')],
  };

  const payload = (bandId, name, concertId = 100) => ({
    bands: [{
      band_id: bandId, name, inserted: 1,
      concerts: [{
        concert_id: concertId, concert_date: '2026-11-02T19:00:00.000Z',
        city: 'Stockholm', country: 'SE', venue: 'Debaser', url: null, metadata: null,
      }],
    }],
  });

  const post = (body) => request(app)
    .post('/wishlists/notify')
    .set(...authHeader({ role: 'SYSTEM' }))
    .send(body);

  beforeEach(() => {
    received = [];
    answer = () => 204;
    prisma.concertDelivery.findMany.mockResolvedValue([]);
    prisma.concertDelivery.createMany.mockResolvedValue({ count: 0 });
    prisma.wishlist.findMany.mockResolvedValue([MINE(), THEIRS()]);
    // Whichever shows the request names, each one the row above.
    prisma.concert.findMany.mockImplementation(async ({ where }) => where.id.in.map((id) => ({ ...CONCERT, id })));
    prisma.notificationSubscription.findMany.mockResolvedValue([]);
  });

  it('stays silent on my webhook for a band only someone else wishlists', async () => {
    // The bug this exists for: a single global webhook meant every band in the
    // database pinged one person, including bands they had never heard of.
    const res = await post(payload(9, 'Someone Elses Band'));

    expect(res.status).toBe(200);
    expect(received.filter((r) => r.path === '/theirs')).toHaveLength(1);
    expect(received.filter((r) => r.path === '/mine')).toHaveLength(0);
  });

  it('posts to a subscriber when a watched band plays a watched city', async () => {
    prisma.notificationSubscription.findMany.mockResolvedValue([
      { user_id: 'user-1', band_id: 9, city_id: 12, user_rel: { id: 'user-1', email: 'me@example.com', settings: null } },
    ]);

    const res = await post(payload(9, 'Someone Elses Band'));

    expect(res.status).toBe(200);
    const mine = received.filter((r) => r.path === '/mine');
    expect(mine).toHaveLength(1);
    expect(mine[0].body.embeds[0].fields[0].value).toContain('Debaser');
  });

  it('does not post to a subscriber whose watch matches nothing in this batch', async () => {
    prisma.notificationSubscription.findMany.mockResolvedValue([
      { user_id: 'user-1', band_id: 4242, city_id: null, user_rel: { id: 'user-1', email: 'me@example.com', settings: null } },
    ]);

    await post(payload(9, 'Someone Elses Band'));

    expect(received.filter((r) => r.path === '/mine')).toHaveLength(0);
  });

  it('sends one message for a concert that is both wishlisted and watched', async () => {
    // Subscribing to a band already on your wishlist is the ordinary case, and
    // it must not double every notification.
    prisma.concert.findMany.mockResolvedValue([{ ...CONCERT, bands: [link(1, 'Opeth')] }]);
    prisma.notificationSubscription.findMany.mockResolvedValue([
      { user_id: 'user-1', band_id: 1, city_id: null, user_rel: { id: 'user-1', email: 'me@example.com', settings: null } },
    ]);

    await post(payload(1, 'Opeth'));

    expect(received.filter((r) => r.path === '/mine')).toHaveLength(1);
  });

  it('mentions the subscriber when they have a discord id in their settings', async () => {
    // Replaces the hardcoded mention the deleted Stockholm pinger carried, so
    // a watched show still buzzes a phone rather than arriving silently.
    prisma.notificationSubscription.findMany.mockResolvedValue([
      {
        user_id: 'user-1', band_id: 9, city_id: 12,
        user_rel: { id: 'user-1', email: 'me@example.com', settings: { discord_user_id: '4242' } },
      },
    ]);

    await post(payload(9, 'Someone Elses Band'));

    const mine = received.filter((r) => r.path === '/mine');
    expect(mine[0].body.content).toBe('<@4242>');
  });

  it('clears the flag on the shows it posted, so the next sync does not send them again', async () => {
    await post(payload(9, 'Someone Elses Band'));

    expect(prisma.concert.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [100] }, notify_pending: true },
      data: { notify_pending: false },
    });
  });

  it('records each post that went through, before stamping the shows announced can fail', async () => {
    // The 500 below leaves the show pending for the next sync, and what was
    // already posted is on record, so that try does not post it again.
    prisma.concert.updateMany.mockRejectedValueOnce(new Error('connection reset'));

    const res = await post(payload(9, 'Someone Elses Band'));

    expect(res.status).toBe(500);
    expect(received.filter((r) => r.path === '/theirs')).toHaveLength(1);
    expect(prisma.concertDelivery.createMany).toHaveBeenCalledWith({
      data: [{ concert_id: 100, band_id: 9, wishlist_id: 8 }], skipDuplicates: true,
    });
    expect(prisma.concert.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({
      data: { notify_pending: false },
    }));
  });

  describe('when a post fails', () => {
    // Both wishlists follow band 9 here, so one show has two recipients.
    const BOTH = () => [
      { ...MINE(), bands: [{ band_rel: { id: 9, name: 'Someone Elses Band', ticketmaster_id: null } }] },
      THEIRS(),
    ];
    const cleared = () => prisma.concert.updateMany.mock.calls
      .filter(([arg]) => arg.data.notify_pending === false)
      .flatMap(([arg]) => arg.where.id.in);

    beforeEach(() => {
      prisma.wishlist.findMany.mockResolvedValue(BOTH());
    });

    it('keeps the show pending, and records who did get it', async () => {
      // The flag was cleared for every show in the request, so the recipient
      // whose post failed was never sent it again.
      answer = (path) => (path === '/mine' ? 503 : 204);

      const res = await post(payload(9, 'Someone Elses Band'));

      expect(res.status).toBe(200);
      expect(cleared()).not.toContain(100);
      expect(prisma.concertDelivery.createMany).toHaveBeenCalledWith({
        data: [{ concert_id: 100, band_id: 9, wishlist_id: 8 }], skipDuplicates: true,
      });
    });

    it('sends the retry only to the recipient that did not get it', async () => {
      prisma.concertDelivery.findMany.mockResolvedValue([{ concert_id: 100, band_id: 9, wishlist_id: 8 }]);

      await post(payload(9, 'Someone Elses Band'));

      expect(received.filter((r) => r.path === '/theirs')).toHaveLength(0);
      expect(received.filter((r) => r.path === '/mine')).toHaveLength(1);
      expect(cleared()).toContain(100);
    });

    it('lets the show go when Discord refuses a webhook for good', async () => {
      // A deleted webhook answers 404 to every retry until the show is past.
      answer = (path) => (path === '/mine' ? 404 : 204);

      await post(payload(9, 'Someone Elses Band'));

      expect(cleared()).toContain(100);
    });

    it('holds only the shows a split post did not get to', async () => {
      // Twenty-five fields fill an embed, so twenty-six shows are two posts.
      // The first went through; only the show in the second is owed.
      answer = (path, nth) => (path === '/theirs' && nth === 2 ? 503 : 204);
      prisma.wishlist.findMany.mockResolvedValue([THEIRS()]);
      const body = payload(9, 'Someone Elses Band');
      body.bands[0].concerts = Array.from({ length: 26 }, (_, i) => ({
        ...body.bands[0].concerts[0], concert_id: 200 + i,
      }));

      await post(body);

      const recorded = prisma.concertDelivery.createMany.mock.calls.flatMap(([arg]) => arg.data);
      expect(recorded.map((d) => d.concert_id)).toEqual(Array.from({ length: 25 }, (_, i) => 200 + i));
      expect(cleared()).toHaveLength(25);
      expect(cleared()).not.toContain(225);
    });

    it('does not stamp a show announced a second time', async () => {
      prisma.concert.findMany.mockResolvedValue([{ ...CONCERT, announced_at: new Date('2026-10-01') }]);
      prisma.concertDelivery.findMany.mockResolvedValue([{ concert_id: 100, band_id: 9, wishlist_id: 8 }]);

      await post(payload(9, 'Someone Elses Band'));

      expect(prisma.concert.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({
        data: { announced_at: expect.any(Date) },
      }));
    });

    it('marks the shows announced once the feeds have them', async () => {
      await post(payload(9, 'Someone Elses Band'));

      expect(prisma.concert.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [100] }, announced_at: null },
        data: { announced_at: expect.any(Date) },
      });
    });
  });

  describe('an act joining a show already announced', () => {
    // Copenhell: one row, its first act posted long ago, a second act merged
    // into it by this sync. Each act after the first used to be filed as a
    // duplicate and reach no one, the festival watch included.
    const FESTIVAL = {
      ...CONCERT, id: 300, name: 'Motionless In White @ Copenhell', venue: 'Copenhell', city: 'Copenhagen', city_id: 40,
      bands: [link(1, 'Opeth', false), link(9, 'Someone Elses Band')],
    };
    const watch = (over) => ({
      user_id: 'user-1', band_id: null, city_id: null, tour_query: null, venue_query: null,
      user_rel: { id: 'user-1', email: 'me@example.com', settings: null }, ...over,
    });
    const to = (path) => received.filter((r) => r.path === path);

    beforeEach(() => {
      prisma.concert.findMany.mockResolvedValue([FESTIVAL]);
    });

    it('tells a festival watch about each act that joins, and which one it is', async () => {
      prisma.notificationSubscription.findMany.mockResolvedValue([watch({ tour_query: 'copenhell' })]);

      await post(payload(9, 'Someone Elses Band', 300));

      expect(to('/mine')).toHaveLength(1);
      expect(to('/mine')[0].body.embeds[0].fields[0].value).toContain('**New on the bill:** Someone Elses Band');
    });

    it('tells whoever follows the act that joined', async () => {
      await post(payload(9, 'Someone Elses Band', 300));

      expect(to('/theirs')).toHaveLength(1);
      expect(to('/theirs')[0].body.embeds[0].title).toBe('New concerts: Someone Elses Band');
      // Opeth was on the bill before: following it is not news of this.
      expect(to('/mine')).toHaveLength(0);
    });

    it('does not tell a band watch again about a show its band was already on', async () => {
      prisma.notificationSubscription.findMany.mockResolvedValue([watch({ band_id: 1 })]);

      await post(payload(9, 'Someone Elses Band', 300));

      expect(to('/mine')).toHaveLength(0);
    });

    it('does not post the show to a city watch for an act it has nothing to do with', async () => {
      // Both join at once. The wishlist post covers Opeth, which this wishlist
      // follows; the city watch must not then post the show again for band 9.
      prisma.concert.findMany.mockResolvedValue([{
        ...FESTIVAL, bands: [link(1, 'Opeth'), link(9, 'Someone Elses Band'), link(4, 'An Old Act', false)],
      }]);
      prisma.notificationSubscription.findMany.mockResolvedValue([watch({ city_id: 40 })]);

      await post(payload(9, 'Someone Elses Band', 300));

      expect(to('/mine')).toHaveLength(1);
      expect(to('/mine')[0].body.embeds[0].title).toBe('New concerts: Opeth');
    });

    it('records each delivery per act, and clears only the links it read', async () => {
      prisma.notificationSubscription.findMany.mockResolvedValue([watch({ tour_query: 'copenhell' })]);

      await post(payload(9, 'Someone Elses Band', 300));

      expect(prisma.concertDelivery.createMany).toHaveBeenCalledWith({
        data: [{ concert_id: 300, band_id: 9, wishlist_id: 7 }], skipDuplicates: true,
      });
      expect(prisma.concertBandReference.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [509] } }, data: { notify_pending: false },
      });
    });

    it('posts nothing about a show whose acts have all been announced', async () => {
      prisma.concert.findMany.mockResolvedValue([{
        ...FESTIVAL, bands: FESTIVAL.bands.map((l) => ({ ...l, notify_pending: false })),
      }]);
      prisma.notificationSubscription.findMany.mockResolvedValue([watch({ tour_query: 'copenhell' })]);

      await post(payload(9, 'Someone Elses Band', 300));

      expect(received).toHaveLength(0);
    });
  });

  it('posts nothing for an entry with no concert_id', async () => {
    // Such an entry was once posted as it came, never read back and never
    // recorded as delivered, so every call announced it again. python-crohn
    // always sends concert_id, so it is not posted at all.
    const body = payload(9, 'Someone Elses Band');
    delete body.bands[0].concerts[0].concert_id;

    const res = await post(body);

    expect(res.status).toBe(200);
    expect(prisma.concert.findMany).not.toHaveBeenCalled();
    expect(received).toHaveLength(0);
  });

  it('announces a show with a 2,000-character link, and the shows after it', async () => {
    // Discord answers 400 to the whole message when a field is over 1,024,
    // and a 400 is settled for good: this show used to take the one after it.
    const longUrl = 'https://x.example/' + 'a'.repeat(2000);
    answer = (path, nth) => {
      const embed = received.at(-1).body.embeds[0];
      const tooLong = embed.title.length > 256
        || embed.fields.some((f) => f.value.length > 1024 || f.name.length > 256);
      return tooLong ? 400 : 204;
    };
    prisma.wishlist.findMany.mockResolvedValue([THEIRS()]);
    prisma.concert.findMany.mockImplementation(async ({ where }) => where.id.in.map((id) => (
      { ...CONCERT, id, url: id === 100 ? longUrl : null }
    )));
    const body = payload(9, 'Someone Elses Band', 100);
    body.bands[0].concerts = [
      { ...body.bands[0].concerts[0], concert_id: 100, url: longUrl },
      { ...body.bands[0].concerts[0], concert_id: 101 },
    ];

    await post(body);

    const recorded = prisma.concertDelivery.createMany.mock.calls.flatMap(([arg]) => arg.data);
    expect(recorded.map((d) => d.concert_id).sort()).toEqual([100, 101]);
    expect(JSON.stringify(received.map((r) => r.body))).not.toContain('a'.repeat(100));
  });
});

describe('GET /wishlists/:id/attendance', () => {
  const WISHLIST = { id: 7, user_id: 'user-1', bands: [] };

  const attendanceRow = (id) => ({
    id,
    created_at: new Date('2026-01-01'),
    missed_bands: [],
    concert_rel: {
      id: id * 10, event_id: `e${id}`, name: null, venue: 'Vega', city: 'Copenhagen',
      country: 'DK', concert_date: new Date('2026-01-01'), url: null, festival: false,
      metadata: null, source: 'songkick', latitude: null, longitude: null,
      on_sale: false, sold_out: false, ticket_sale_start: null, price_min: null, price_max: null,
      price_currency: null, weather: null, bands: [],
    },
  });

  beforeEach(() => {
    prisma.wishlist.findUnique.mockResolvedValue(WISHLIST);
  });

  it('flags a show that has photographs, and one that has only video as video', async () => {
    // has_photos used to mean any media at all, and the list draws it as "This
    // night has photographs" — a night with three clips and no photograph said
    // it had photographs.
    prisma.concertAttendance.findMany.mockResolvedValue([attendanceRow(1), attendanceRow(2), attendanceRow(3)]);
    // groupBy, not the raw rows: this is the same shape countMediaForAttendances
    // uses to decide whether a show has any media, just grouped per attendance
    // and kind instead of summed across all of them.
    prisma.concertMedia.groupBy.mockResolvedValue([
      { attendance_id: 1, kind: 'PHOTO', _count: 3 },
      { attendance_id: 1, kind: 'VIDEO', _count: 1 },
      { attendance_id: 2, kind: 'VIDEO', _count: 2 },
    ]);

    const res = await request(app).get('/wishlists/7/attendance').set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(200);
    expect(prisma.concertMedia.groupBy).toHaveBeenCalledWith(expect.objectContaining({ by: ['attendance_id', 'kind'] }));
    const flags = (id) => {
      const { has_photos, has_videos } = res.body.attendance.find((a) => a.attendance_id === id);
      return { has_photos, has_videos };
    };
    expect(flags(1)).toEqual({ has_photos: true, has_videos: true });
    expect(flags(2)).toEqual({ has_photos: false, has_videos: true });
    expect(flags(3)).toEqual({ has_photos: false, has_videos: false });
  });

  it('skips the media lookup entirely when there is no attendance', async () => {
    prisma.concertAttendance.findMany.mockResolvedValue([]);

    const res = await request(app).get('/wishlists/7/attendance').set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(200);
    expect(res.body.attendance).toEqual([]);
    expect(prisma.concertMedia.groupBy).not.toHaveBeenCalled();
  });

  it('marks an act you missed on the bill, and leaves the rest of it seen', async () => {
    const band = (id, name) => ({ setlist: null, band_rel: { id, name } });
    prisma.concertAttendance.findMany.mockResolvedValue([{
      ...attendanceRow(1),
      missed_bands: [{ band_id: 2 }],
      concert_rel: { ...attendanceRow(1).concert_rel, bands: [band(1, 'Gojira'), band(2, 'Mastodon')] },
    }]);
    prisma.concertMedia.groupBy.mockResolvedValue([]);

    const res = await request(app).get('/wishlists/7/attendance').set(...authHeader({ id: 'user-1' }));

    const bands = res.body.attendance[0].concert.participating_bands;
    expect(bands.find((b) => b.id === 1).missed).toBe(false);
    expect(bands.find((b) => b.id === 2).missed).toBe(true);
  });

  it('returns the night\'s notes and rating, and null for a night with neither (THO-823)', async () => {
    prisma.concertAttendance.findMany.mockResolvedValue([
      { ...attendanceRow(1), notes: 'Front row, lost a shoe', rating: 5 },
      attendanceRow(2),
    ]);
    prisma.concertMedia.groupBy.mockResolvedValue([]);

    const res = await request(app).get('/wishlists/7/attendance').set(...authHeader({ id: 'user-1' }));

    const diary = (id) => {
      const { notes, rating } = res.body.attendance.find((a) => a.attendance_id === id);
      return { notes, rating };
    };
    expect(diary(1)).toEqual({ notes: 'Front row, lost a shoe', rating: 5 });
    expect(diary(2)).toEqual({ notes: null, rating: null });
  });

  it('returns when ticket sales open, so a Going card can say the sale has not started (THO-812)', async () => {
    // on_sale is true by default at the sources, so a card reading only that
    // flag would say "On sale" for a sale that opens next week.
    const saleStartTho812 = new Date('2026-11-14T10:00:00Z');
    prisma.concertAttendance.findMany.mockResolvedValue([{
      ...attendanceRow(1),
      concert_rel: { ...attendanceRow(1).concert_rel, on_sale: true, ticket_sale_start: saleStartTho812 },
    }]);
    prisma.concertMedia.groupBy.mockResolvedValue([]);

    const res = await request(app).get('/wishlists/7/attendance').set(...authHeader({ id: 'user-1' }));

    const select = prisma.concertAttendance.findMany.mock.calls[0][0].include.concert_rel.select;
    expect(select.ticket_sale_start).toBe(true);
    expect(res.body.attendance[0].concert.ticket_sale_start).toBe('2026-11-14T10:00:00.000Z');
  });

  it("leaves a show you missed a band at out of that band's own list", async () => {
    prisma.concertAttendance.findMany.mockResolvedValue([]);

    await request(app).get('/wishlists/7/attendance?band_id=5').set(...authHeader({ id: 'user-1' }));

    expect(prisma.concertAttendance.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        concert_rel: { bands: { some: { band: 5 } } },
        missed_bands: { none: { band_id: 5 } },
      }),
    }));
  });
});

describe('GET /wishlists/:id/attendance without the songs (THO-967)', () => {
  const setlistTho967 = {
    url: 'https://www.setlist.fm/setlist/gojira/2026/vega-63de4613.html',
    songs: [{ name: 'Intro', tape: true }, { name: 'Stranded' }, { name: 'Amazonia', tape: false }],
  };
  const attendanceWithSetlistTho967 = () => ({
    id: 1,
    created_at: new Date('2026-01-01'),
    missed_bands: [],
    concert_rel: {
      id: 10, event_id: 'e1', name: null, venue: 'Vega', city: 'Copenhagen', country: 'DK',
      concert_date: new Date('2026-01-01'), url: null, festival: false, metadata: null,
      source: 'songkick', latitude: null, longitude: null, on_sale: false, sold_out: false,
      ticket_sale_start: null, price_min: null, price_max: null, price_currency: null, weather: null,
      bands: [
        { setlist: setlistTho967, band_rel: { id: 1, name: 'Gojira' } },
        { setlist: null, band_rel: { id: 2, name: 'Mastodon' } },
      ],
    },
  });

  beforeEach(() => {
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1', bands: [{ band_id: 1, tier: 'LOVE' }, { band_id: 2, tier: 'LIKE' }] });
    prisma.concertMedia.groupBy.mockResolvedValue([]);
  });

  it('leaves each band\'s setlist songs out of the full list and says how many there are', async () => {
    // The app reads this list on every load, and it carried every song of
    // every set in the history for cards whose setlists start closed.
    prisma.concertAttendance.findMany.mockResolvedValue([attendanceWithSetlistTho967()]);

    const res = await request(app).get('/wishlists/7/attendance').set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(200);
    const [gojira, mastodon] = res.body.attendance[0].concert.participating_bands;
    expect(gojira).not.toHaveProperty('setlist');
    // Tape is not a song the band played: two, not three.
    expect(gojira).toMatchObject({ id: 1, setlist_songs: 2, setlist_url: setlistTho967.url });
    expect(mastodon).not.toHaveProperty('setlist');
    expect(mastodon).toMatchObject({ id: 2, setlist_songs: 0, setlist_url: null });
  });

  it('keeps full setlists on one band\'s list', async () => {
    // ?band_id= is the band page's own short list, which draws the songs open.
    prisma.concertAttendance.findMany.mockResolvedValue([attendanceWithSetlistTho967()]);

    const res = await request(app).get('/wishlists/7/attendance?band_id=1').set(...authHeader({ id: 'user-1' }));

    const [gojira] = res.body.attendance[0].concert.participating_bands;
    expect(gojira.setlist).toEqual(setlistTho967);
    expect(gojira.setlist_songs).toBe(2);
  });
});

describe('GET /wishlists/:id/attendance/setlists (THO-967)', () => {
  const user = authHeader({ id: 'user-1' });

  beforeEach(() => {
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1', bands: [{ band_id: 1 }, { band_id: 2 }] });
  });

  it('answers a card\'s setlists only for shows on this wishlist', async () => {
    const songsTho967 = { songs: [{ name: 'Stranded' }] };
    prisma.concertBandReference.findMany.mockResolvedValue([
      { concert: 10, band: 1, setlist: songsTho967 },
      { concert: 11, band: 2, setlist: null },
    ]);

    const res = await request(app).get('/wishlists/7/attendance/setlists?concert_ids=10,11').set(...user);

    expect(res.status).toBe(200);
    // The fake does not filter, so the filter is read off the query: the
    // shows asked for, only where this wishlist went, only its own bands.
    expect(prisma.concertBandReference.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        concert: { in: [10, 11] },
        band: { in: [1, 2] },
        concert_rel: { attendances: { some: { wishlist_id: 7 } } },
      },
    }));
    expect(res.body).toEqual({ setlists: [{ concert_id: 10, band_id: 1, setlist: songsTho967 }] });
  });

  it('refuses more than fifty concert ids', async () => {
    const fiftyOneTho967 = Array.from({ length: 51 }, (_, i) => i + 1).join(',');

    const res = await request(app).get(`/wishlists/7/attendance/setlists?concert_ids=${fiftyOneTho967}`).set(...user);

    expect(res.status).toBe(400);
    expect(prisma.concertBandReference.findMany).not.toHaveBeenCalled();
  });

  it('refuses a concert id that is not a whole number', async () => {
    for (const ids of ['1,2.5', '1,abc', '', '1,,2', '-3']) {
      const res = await request(app).get(`/wishlists/7/attendance/setlists?concert_ids=${ids}`).set(...user);
      expect([ids, res.status]).toEqual([ids, 400]);
    }
    const missing = await request(app).get('/wishlists/7/attendance/setlists').set(...user);
    expect(missing.status).toBe(400);
    expect(prisma.concertBandReference.findMany).not.toHaveBeenCalled();
  });
});

describe('PUT /wishlists/:id/attendance/missed', () => {
  const WISHLIST = { id: 7, user_id: 'user-1' };
  const put = (body) => request(app)
    .put('/wishlists/7/attendance/missed')
    .set(...authHeader({ id: 'user-1' }))
    .send(body);
  // An attendance as the route reads it: just whether its bill has the band.
  const row = (id, onBill) => ({ id, concert_rel: { bands: onBill ? [{ band: 3 }] : [] } });

  beforeEach(() => {
    prisma.wishlist.findUnique.mockResolvedValue(WISHLIST);
  });

  it("marks the act missed on each of the night's shows whose bill has it, and no other", async () => {
    // A festival day: the act played one stage's show of the two.
    prisma.concertAttendance.findMany.mockResolvedValue([row(11, true), row(12, false)]);

    const res = await put({ attendance_ids: [11, 12], band_id: 3, missed: true });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ band_id: 3, missed: true, attendance_ids: [11] });
    expect(prisma.concertAttendance.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { in: [11, 12] }, wishlist_id: 7 },
    }));
    expect(prisma.attendanceMissedBand.createMany).toHaveBeenCalledWith({
      data: [{ attendance_id: 11, band_id: 3 }],
      skipDuplicates: true,
    });
  });

  it('takes the mark off every show it was asked about', async () => {
    prisma.concertAttendance.findMany.mockResolvedValue([row(11, true), row(12, false)]);

    const res = await put({ attendance_ids: [11, 12], band_id: 3, missed: false });

    expect(res.status).toBe(200);
    expect(prisma.attendanceMissedBand.deleteMany).toHaveBeenCalledWith({
      where: { attendance_id: { in: [11, 12] }, band_id: 3 },
    });
    expect(prisma.attendanceMissedBand.createMany).not.toHaveBeenCalled();
  });

  it('refuses an act that is not on the bill of any of them', async () => {
    prisma.concertAttendance.findMany.mockResolvedValue([row(11, false)]);

    const res = await put({ attendance_ids: [11], band_id: 3, missed: true });

    expect(res.status).toBe(400);
    expect(prisma.attendanceMissedBand.createMany).not.toHaveBeenCalled();
  });

  it("writes nothing when one of the shows is not on this wishlist", async () => {
    // Asked for two, found one: the other is someone else's, or gone.
    prisma.concertAttendance.findMany.mockResolvedValue([row(11, true)]);

    const res = await put({ attendance_ids: [11, 99], band_id: 3, missed: true });

    expect(res.status).toBe(404);
    expect(prisma.attendanceMissedBand.createMany).not.toHaveBeenCalled();
    expect(prisma.attendanceMissedBand.deleteMany).not.toHaveBeenCalled();
  });

  it.each([
    ['no shows', { attendance_ids: [], band_id: 3, missed: true }],
    ['a show that is not an id', { attendance_ids: ['x'], band_id: 3, missed: true }],
    ['no band', { attendance_ids: [11], missed: true }],
    ['a yes or no that is neither', { attendance_ids: [11], band_id: 3, missed: 'maybe' }],
    ['no yes or no at all', { attendance_ids: [11], band_id: 3 }],
  ])('turns away %s', async (_label, body) => {
    const res = await put(body);

    expect(res.status).toBe(400);
    expect(prisma.concertAttendance.findMany).not.toHaveBeenCalled();
  });
});

describe('GET /wishlists/:id times_seen', () => {
  const band = (id, name) => ({
    id, name, setlist: null, MBID: null, songkick_url: null, bandsintown_url: null,
  });
  // A seen-count row as computeSeenCounts reads it.
  const seen = (date, bands, missed = [], venue = 'Festivalpark Stenehei') => ({
    concert_rel: {
      concert_date: new Date(date), venue, city: 'Dessel',
      bands: bands.map((id) => ({ band: id })),
    },
    missed_bands: missed.map((id) => ({ band_id: id })),
  });

  beforeEach(() => {
    prisma.wishlist.findUnique.mockResolvedValue({
      id: 7, user_id: 'user-1', name: 'My Wishlist',
      bands: [
        { band_id: 1, tier: 'LOVE', band_rel: band(1, 'Gojira') },
        { band_id: 2, tier: 'LIKE', band_rel: band(2, 'Mastodon') },
      ],
    });
    prisma.band.findMany.mockResolvedValue([]);
  });

  const timesSeen = async () => {
    const res = await request(app).get('/wishlists/7').set(...authHeader({ id: 'user-1' }));
    expect(res.status).toBe(200);
    return Object.fromEntries(res.body.bands.map((b) => [b.name, b.times_seen]));
  };

  it("counts every act of a festival day, not just the first record's", async () => {
    // Bandsintown's shape: one record per act, all at the same grounds.
    prisma.concertAttendance.findMany.mockResolvedValue([
      seen('2025-06-21', [1]),
      seen('2025-06-21', [2]),
    ]);

    expect(await timesSeen()).toEqual({ Gojira: 1, Mastodon: 1 });
  });

  it('does not count a show tonight as seen before the day is over (THO-1314)', async () => {
    // Going to a show with no start time (stored at 00:00Z) is not having seen it.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-23T18:00:00Z'));
      prisma.concertAttendance.findMany.mockImplementation(async ({ where }) => [
        seen('2026-12-22', [1]),
        ...(new Date('2026-12-23T00:00:00Z') < where.concert_rel.concert_date.lt ? [seen('2026-12-23', [1])] : []),
      ]);

      expect((await timesSeen()).Gojira).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves out an act you missed, whichever copy of the night says so', async () => {
    prisma.concertAttendance.findMany.mockResolvedValue([
      seen('2025-06-21', [1, 2]),
      // The next day, imported twice: once with the mark, once without.
      seen('2025-06-22', [1, 2], [2]),
      seen('2025-06-22', [2]),
    ]);

    expect(await timesSeen()).toEqual({ Gojira: 2, Mastodon: 1 });
  });

  it('counts an act listed under two stages of one day once', async () => {
    // Bandsintown files the day's acts under the grounds and under each stage.
    prisma.concertAttendance.findMany.mockResolvedValue([
      seen('2025-06-21', [1]),
      seen('2025-06-21', [1, 2], [], 'South Stage'),
    ]);

    expect(await timesSeen()).toEqual({ Gojira: 1, Mastodon: 1 });
  });

  it('takes a missed mark under one stage name for the whole day', async () => {
    prisma.concertAttendance.findMany.mockResolvedValue([
      seen('2025-06-21', [1], [1]),
      seen('2025-06-21', [1, 2], [], 'South Stage'),
    ]);

    expect(await timesSeen()).toEqual({ Gojira: 0, Mastodon: 1 });
  });
});

describe('DELETE /wishlists/:id/attendance/:concertId', () => {
  // This is the one call site of the four that refuses instead of detaching:
  // un-attending a show is the user's own call, not a cleanup sweep, and it is
  // not a request to delete their photographs. The other three call sites
  // (admin concert delete, and the two orphan sweeps in routes/data/bands/)
  // are covered in routes/data/bands.test.js.
  const WISHLIST = { id: 7, user_id: 'user-1', bands: [] };
  const ATTENDANCE = { id: 42 };

  beforeEach(() => {
    prisma.wishlist.findUnique.mockResolvedValue(WISHLIST);
    prisma.concertAttendance.findUnique.mockResolvedValue(ATTENDANCE);
  });

  it('refuses with a 409 naming the photo count, and deletes nothing, when media is attached', async () => {
    prisma.concertMedia.count.mockResolvedValue(3);

    const res = await request(app)
      .delete('/wishlists/7/attendance/99')
      .set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/3 photos attached/);
    expect(prisma.concertAttendance.delete).not.toHaveBeenCalled();
    // Counted by ATTENDANCE id (42), not the concert id in the URL (99). Both
    // are integers, both are in scope at the call site, and three of the four
    // sites that take attendance ids have been handed a concert id at some
    // point. Nothing here pinned it: mutating the argument to [concertId] left
    // the whole suite green, and the live version of that mistake counts zero,
    // lets the delete through, and hands the user a 500 from the restricting
    // foreign key instead of this sentence.
    expect(prisma.concertMedia.count).toHaveBeenCalledWith({
      where: { attendance_id: { in: [42] } },
    });
  });

  it('singularises the count for exactly one photo', async () => {
    prisma.concertMedia.count.mockResolvedValue(1);

    const res = await request(app)
      .delete('/wishlists/7/attendance/99')
      .set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/1 photo attached/);
  });

  it('deletes the attendance normally when no media is attached', async () => {
    prisma.concertMedia.count.mockResolvedValue(0);
    prisma.concertAttendance.delete.mockResolvedValue(ATTENDANCE);

    const res = await request(app)
      .delete('/wishlists/7/attendance/99')
      .set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(200);
    expect(prisma.concertAttendance.delete).toHaveBeenCalledWith({ where: { id: 42 } });
  });
});

describe('POST /wishlists/:id/attendance', () => {
  // enrichConcertBands reaches setlist.fm through axios, so a spy on the same
  // CommonJS copy counts the calls that spend the shared key.
  const axios = createRequire(import.meta.url)('axios');
  let tho425Searches;
  let tho425Caller;
  const tho425Concert = (concert_date) => ({ id: 5, concert_date, venue: 'Ullevi', city: 'Gothenburg', bands: [] });
  const tho425Mark = (user = 'user-1') => request(app)
    .post('/wishlists/7/attendance').set(...authHeader({ id: user })).send({ concert_id: 5 });
  // Enrichment runs after the response, so give it a tick to reach axios.
  const tho425Settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  beforeEach(() => {
    process.env.SETLIST_API_KEY = 'test-key';
    tho425Caller = 'user-1';
    tho425Searches = vi.spyOn(axios, 'get').mockResolvedValue({ data: { setlist: [] } });
    prisma.wishlist.findUnique.mockImplementation(async () => ({ id: 7, user_id: tho425Caller }));
    prisma.concertBandReference.findMany.mockResolvedValue([]);
    prisma.concertAttendance.findUnique.mockResolvedValue(null);
    prisma.concertAttendance.upsert.mockResolvedValue({ id: 900 });
  });

  it('searches setlist.fm once for a past show it marks for the first time', async () => {
    prisma.concert.findUnique.mockResolvedValue(tho425Concert(new Date('2026-06-24T12:00:00Z')));
    expect((await tho425Mark()).status).toBe(200);
    await tho425Settle();
    expect(tho425Searches).toHaveBeenCalledTimes(1);
    expect(tho425Searches.mock.calls[0][1].params).toMatchObject({ date: '24-06-2026', venueName: 'Ullevi' });
  });

  it('does not search for a show still to come', async () => {
    prisma.concert.findUnique.mockResolvedValue(tho425Concert(new Date('2027-06-01T00:00:00Z')));
    expect((await tho425Mark()).status).toBe(200);
    await tho425Settle();
    expect(tho425Searches).not.toHaveBeenCalled();
  });

  it('does not search again when the show was already marked', async () => {
    prisma.concert.findUnique.mockResolvedValue(tho425Concert(new Date('2026-06-24T12:00:00Z')));
    prisma.concertAttendance.findUnique.mockResolvedValue({ id: 900 });
    expect((await tho425Mark()).status).toBe(200);
    await tho425Settle();
    expect(tho425Searches).not.toHaveBeenCalled();
  });

  it('stops one account at the shared setlist.fm budget', async () => {
    prisma.concert.findUnique.mockResolvedValue(tho425Concert(new Date('2027-06-01T00:00:00Z')));
    tho425Caller = 'tho-425-greedy';
    for (let i = 0; i < 100; i++) {
      // eslint-disable-next-line no-await-in-loop
      expect((await tho425Mark('tho-425-greedy')).status).toBe(200);
    }
    expect((await tho425Mark('tho-425-greedy')).status).toBe(429);
    tho425Caller = 'tho-425-other';
    expect((await tho425Mark('tho-425-other')).status).toBe(200);
  });
});

describe('POST /wishlists/:id/attendance/from-setlist', () => {
  // The router's own copy of the setlist.fm client: it is CommonJS and loads
  // its dependencies through Node's require, which an ESM import does not share.
  const setlistFm = createRequire(import.meta.url)('../../utils/setlistFm.js');

  const SETLIST = {
    id: '63de4613',
    eventDate: '24-06-2026',
    url: 'https://www.setlist.fm/setlist/gojira/2026/falan-63de4613.html',
    artist: { mbid: '65f4f0c5-ef9e-490c-aee3-909e7ae6b2ab', name: 'Gojira' },
    venue: { name: 'Fållan', city: { name: 'Stockholm', country: { code: 'SE' }, coords: { lat: 59.3, long: 18.0 } } },
    sets: { set: [{ song: [{ name: 'Stranded' }] }] },
  };

  const axios = createRequire(import.meta.url)('axios');

  beforeEach(() => {
    process.env.SETLIST_API_KEY = 'test-key';
    // THO-673: a 200 from this route starts enrichConcertBands after the
    // response, and it searches setlist.fm through axios. Unstubbed, that
    // reached the real network in CI, took an unpredictable time to fail, and
    // then called concertBandReference.findMany in whichever test happened to be
    // running: GET /wishlists/:id/new read it as its own first call and failed
    // on main, one run in a few. Answered here, it ends within the test.
    vi.spyOn(axios, 'get').mockResolvedValue({ data: { setlist: [] } });
    vi.spyOn(setlistFm, 'fetchSetlistById').mockResolvedValue(SETLIST);
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1' });
    prisma.band.findUnique.mockResolvedValue({ id: 3, MBID: SETLIST.artist.mbid });
    prisma.city.findMany.mockResolvedValue([]);
    prisma.city.upsert.mockResolvedValue({ id: 12, latitude: 59.3 });
    prisma.concert.upsert.mockResolvedValue({ id: 500 });
    // utils/venueMatch.js's INSERT ... RETURNING id.
    prisma.$queryRaw.mockResolvedValue([{ id: 31 }]);
    prisma.concert.updateMany.mockResolvedValue({ count: 0 });
    prisma.concertBandReference.upsert.mockResolvedValue({});
    prisma.concertAttendance.upsert.mockResolvedValue({ id: 900 });
  });

  const post = (body) => request(app)
    .post('/wishlists/7/attendance/from-setlist')
    .set(...authHeader({ id: 'user-1' }))
    .send(body);

  it('takes the show from setlist.fm and ignores what the client says about it', async () => {
    // The body used to be the source for all of this, written into the table
    // every account reads.
    const res = await post({
      setlistfm_id: '63de4613', band_id: 3,
      date: '01-01-2030', venue: 'Somewhere else', city: 'Nowhere', country: 'XX',
      url: 'https://evil.example/', songs: [{ name: 'Not played' }],
    });

    expect(res.status).toBe(200);
    expect(setlistFm.fetchSetlistById).toHaveBeenCalledWith('63de4613');
    expect(prisma.concert.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { event_id: 'sfm_63de4613' },
      create: expect.objectContaining({
        venue: 'Fållan', city: 'Stockholm', country: 'SE',
        concert_date: new Date('2026-06-24T12:00:00Z'),
        url: SETLIST.url,
        venue_id: 31,
        // Listed by setlist.fm alone, for the source pills (THO-775).
        source: 'setlistfm',
        sources: ['setlistfm'],
      }),
    }));
    // Filed under its City with no position: setlist.fm's is the city's.
    expect(prisma.$queryRaw.mock.calls[0].slice(1)).toEqual(['Fållan', 'Fållan', 12, null, null]);
    expect(prisma.concertBandReference.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ setlist: { songs: [{ name: 'Stranded', cover: null, tape: false }] } }),
    }));
  });

  it('files the show under a stored city it sits in', async () => {
    setlistFm.fetchSetlistById.mockResolvedValue({
      ...SETLIST,
      venue: { ...SETLIST.venue, city: { ...SETLIST.venue.city, name: 'Solna', coords: { lat: 59.36, long: 18.0 } } },
    });
    prisma.city.findMany.mockResolvedValue([{ id: 12, name: 'Stockholm', country: 'SE', latitude: 59.33, longitude: 18.07 }]);

    const res = await post({ setlistfm_id: '63de4613', band_id: 3 });

    expect(res.status).toBe(200);
    expect(prisma.city.upsert.mock.calls[0][0].where).toEqual({ name_country: { name: 'Stockholm', country: 'SE' } });
    expect(prisma.concert.upsert.mock.calls[0][0].create).toMatchObject({ city: 'Stockholm', city_id: 12 });
  });

  it('refuses a show that has not happened yet', async () => {
    setlistFm.fetchSetlistById.mockResolvedValue({ ...SETLIST, eventDate: '01-01-2099' });

    const res = await post({ setlistfm_id: '63de4613', band_id: 3 });

    expect(res.status).toBe(400);
    expect(prisma.concert.upsert).not.toHaveBeenCalled();
  });

  it('refuses a setlist by a different artist than the band named', async () => {
    prisma.band.findUnique.mockResolvedValue({ id: 3, MBID: 'ca891d65-d9b0-4258-89f7-e6ba29d83767' });

    const res = await post({ setlistfm_id: '63de4613', band_id: 3 });

    expect(res.status).toBe(400);
    expect(prisma.concert.upsert).not.toHaveBeenCalled();
  });

  it('matches an MBID stored in capitals — quick-add accepts either case', async () => {
    prisma.band.findUnique.mockResolvedValue({ id: 3, MBID: SETLIST.artist.mbid.toUpperCase() });

    const res = await post({ setlistfm_id: '63de4613', band_id: 3 });

    expect(res.status).toBe(200);
  });

  it('files the show under the id it asked for, even if the answer lacks one', async () => {
    // "sfm_null" would have made every such show one concert.
    setlistFm.fetchSetlistById.mockResolvedValue({ ...SETLIST, id: undefined });

    const res = await post({ setlistfm_id: '63de4613', band_id: 3 });

    expect(res.status).toBe(200);
    expect(prisma.concert.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { event_id: 'sfm_63de4613' },
    }));
  });

  it('refuses an id that could steer the request elsewhere on setlist.fm', async () => {
    const res = await post({ setlistfm_id: '../artist/x/setlists', band_id: 3 });

    expect(res.status).toBe(400);
    expect(setlistFm.fetchSetlistById).not.toHaveBeenCalled();
  });

  it('answers 404 for a band that does not exist, before asking setlist.fm', async () => {
    prisma.band.findUnique.mockResolvedValue(null);

    const res = await post({ setlistfm_id: '63de4613', band_id: 3 });

    expect(res.status).toBe(404);
    expect(setlistFm.fetchSetlistById).not.toHaveBeenCalled();
  });

  it('passes setlist.fm\'s own 404 on', async () => {
    setlistFm.fetchSetlistById.mockRejectedValue(Object.assign(new Error('nope'), { response: { status: 404 } }));

    const res = await post({ setlistfm_id: '63de4613', band_id: 3 });

    expect(res.status).toBe(404);
  });

  it('does nothing for someone else\'s wishlist', async () => {
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-2' });

    const res = await post({ setlistfm_id: '63de4613', band_id: 3 });

    expect(res.status).toBe(403);
    expect(setlistFm.fetchSetlistById).not.toHaveBeenCalled();
  });
});

describe('PATCH /wishlists/:id/attendance/:concertId (THO-823)', () => {
  const tho823Patch = (body) => request(app)
    .patch('/wishlists/7/attendance/99')
    .set(...authHeader({ id: 'user-1' }))
    .send(body);

  beforeEach(() => {
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1' });
    prisma.concertAttendance.findUnique.mockResolvedValue({ id: 42 });
    prisma.concertAttendance.update.mockImplementation(async ({ data }) => ({
      id: 42, notes: null, rating: null, ...data,
    }));
  });

  it('saves notes and a rating and answers with both', async () => {
    const res = await tho823Patch({ notes: 'Best encore of the year', rating: 4 });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ attendance_id: 42, notes: 'Best encore of the year', rating: 4 });
    // Looked up by the attendance's own key, then written by its id: the URL
    // names a concert, and the concert is not what is being changed.
    expect(prisma.concertAttendance.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { wishlist_id_concert_id: { wishlist_id: 7, concert_id: 99 } },
    }));
    expect(prisma.concertAttendance.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 42 }, data: { notes: 'Best encore of the year', rating: 4 },
    }));
  });

  it('clears one with null and leaves the other alone', async () => {
    const res = await tho823Patch({ rating: null });

    expect(res.status).toBe(200);
    // Only the key that was sent: notes is not in the write at all.
    expect(prisma.concertAttendance.update.mock.calls[0][0].data).toEqual({ rating: null });
  });

  it.each([0, 6, 3.5, '4 stars'])('refuses a rating of %s and writes nothing', async (rating) => {
    const res = await tho823Patch({ rating });

    expect(res.status).toBe(400);
    expect(prisma.concertAttendance.update).not.toHaveBeenCalled();
  });

  it('stores blank notes as null and trims the rest', async () => {
    await tho823Patch({ notes: '   \n ' });
    await tho823Patch({ notes: '  Loud.  ' });

    expect(prisma.concertAttendance.update.mock.calls[0][0].data).toEqual({ notes: null });
    expect(prisma.concertAttendance.update.mock.calls[1][0].data).toEqual({ notes: 'Loud.' });
  });

  it('refuses notes over 5000 characters, and takes exactly 5000', async () => {
    expect((await tho823Patch({ notes: 'x'.repeat(5001) })).status).toBe(400);
    expect(prisma.concertAttendance.update).not.toHaveBeenCalled();
    expect((await tho823Patch({ notes: 'x'.repeat(5000) })).status).toBe(200);
  });

  it('refuses notes that are not text', async () => {
    expect((await tho823Patch({ notes: 12 })).status).toBe(400);
  });

  // express-validator checks a list one element at a time: [] passed isInt,
  // reached Prisma as NaN and was a 500; [4, 5] was stored as 4.
  it.each([
    ['an empty list for rating', { rating: [] }],
    ['a list of ratings', { rating: [4, 5] }],
    ['a list of notes', { notes: ['one', 'two'] }],
  ])('refuses %s with 400 and writes nothing', async (_, body) => {
    const res = await tho823Patch(body);

    expect(res.status).toBe(400);
    expect(prisma.concertAttendance.update).not.toHaveBeenCalled();
  });

  it('needs at least one of notes or rating', async () => {
    const res = await tho823Patch({});

    expect(res.status).toBe(400);
    expect(prisma.wishlist.findUnique).not.toHaveBeenCalled();
  });

  it('answers 404 for a show that is not in the list', async () => {
    prisma.concertAttendance.findUnique.mockResolvedValue(null);

    const res = await tho823Patch({ rating: 3 });

    expect(res.status).toBe(404);
    expect(prisma.concertAttendance.update).not.toHaveBeenCalled();
  });
});

describe('POST /wishlists/:id/attendance/:concertId/move (THO-823)', () => {
  const setlistFm = createRequire(import.meta.url)('../../utils/setlistFm.js');
  const axios = createRequire(import.meta.url)('axios');
  const { readFile, writeFile, mkdir, mkdtemp } = createRequire(import.meta.url)('node:fs/promises');
  const { readFileSync, writeFileSync } = createRequire(import.meta.url)('node:fs');
  const { tmpdir } = createRequire(import.meta.url)('node:os');
  const { join } = createRequire(import.meta.url)('node:path');

  // The show it was filed under (99, wrongly dated) and the one it really was.
  const THO823_FROM = 99;
  const THO823_RIGHT = {
    id: 77, concert_date: new Date('2026-06-24T12:00:00Z'), venue: 'Fållan', city: 'Stockholm', country: 'SE',
  };
  const THO823_SETLIST = {
    id: '63de4613',
    eventDate: '24-06-2026',
    url: 'https://www.setlist.fm/setlist/gojira/2026/falan-63de4613.html',
    artist: { mbid: '65f4f0c5-ef9e-490c-aee3-909e7ae6b2ab', name: 'Gojira' },
    venue: { name: 'Fållan', city: { name: 'Stockholm', country: { code: 'SE' }, coords: { lat: 59.3, long: 18.0 } } },
    sets: { set: [{ song: [{ name: 'Stranded' }] }] },
  };
  // Which concerts this wishlist already attends, by concert id.
  let tho823Attending;
  let tho823Root;

  const tho823Move = (body) => request(app)
    .post(`/wishlists/7/attendance/${THO823_FROM}/move`)
    .set(...authHeader({ id: 'user-1' }))
    .send(body);
  // Enrichment runs after the response; let it finish inside the test.
  const tho823Settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  const tho823SidecarPath = (relDir) => join(tho823Root, 'archive', relDir, 'concert-media.json');
  const tho823WriteSidecar = async (relDir, sidecar) => {
    await mkdir(join(tho823Root, 'archive', relDir), { recursive: true });
    await writeFile(tho823SidecarPath(relDir), JSON.stringify(sidecar));
  };
  const tho823ReadSidecar = async (relDir) => JSON.parse(await readFile(tho823SidecarPath(relDir), 'utf8'));
  const tho823OldSidecar = (files) => ({
    version: 1, concert_id: THO823_FROM, user_id: 'user-1',
    concert: { date: '2026-06-23', venue: 'Fållan', city: 'Stockholm', country: 'SE' },
    files,
  });

  beforeEach(async () => {
    tho823Root = await mkdtemp(join(tmpdir(), 'tho823-move-'));
    process.env.MEDIA_ROOT = tho823Root;
    process.env.SETLIST_API_KEY = 'test-key';
    tho823Attending = new Map([[THO823_FROM, { id: 42 }]]);
    vi.spyOn(axios, 'get').mockResolvedValue({ data: { setlist: [] } });
    vi.spyOn(setlistFm, 'fetchSetlistById').mockResolvedValue(THO823_SETLIST);
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1' });
    prisma.concertAttendance.findUnique.mockImplementation(async ({ where }) => (
      tho823Attending.get(where.wishlist_id_concert_id.concert_id) ?? null
    ));
    prisma.concertAttendance.updateMany.mockResolvedValue({ count: 1 });
    prisma.mediaAlbumShareLink.findMany.mockResolvedValue([]);
    prisma.concert.findUnique.mockImplementation(async ({ where }) => (
      where.id === THO823_RIGHT.id ? THO823_RIGHT : null
    ));
    prisma.concertMedia.findMany.mockResolvedValue([]);
    prisma.concertBandReference.findMany.mockResolvedValue([]);
    // The setlist.fm form's shared row, as from-setlist makes it.
    prisma.band.findUnique.mockResolvedValue({ id: 3, MBID: THO823_SETLIST.artist.mbid });
    prisma.city.findMany.mockResolvedValue([]);
    prisma.city.upsert.mockResolvedValue({ id: 12, latitude: 59.3 });
    prisma.concert.upsert.mockResolvedValue({ id: THO823_RIGHT.id });
    prisma.$queryRaw.mockResolvedValue([{ id: 31 }]);
    prisma.concert.updateMany.mockResolvedValue({ count: 0 });
    prisma.concertBandReference.upsert.mockResolvedValue({});
  });

  it('re-points the attendance at an existing concert and keeps its id', async () => {
    const res = await tho823Move({ concert_id: THO823_RIGHT.id });
    await tho823Settle();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ attendance_id: 42, concert_id: THO823_RIGHT.id });
    // An update of the same row, not a delete and a create: the media rows,
    // the missed marks and the diary all hang off attendance 42.
    expect(prisma.concertAttendance.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.concertAttendance.updateMany).toHaveBeenCalledWith({
      where: { id: 42, concert_id: THO823_FROM }, data: { concert_id: THO823_RIGHT.id },
    });
    expect(prisma.concertAttendance.delete).not.toHaveBeenCalled();
    expect(prisma.concertAttendance.create).not.toHaveBeenCalled();
  });

  it('rewrites the sidecar of every folder the media is in, keeping the files', async () => {
    const files = [{ name: 'IMG_1.jpg', kind: 'PHOTO' }];
    await tho823WriteSidecar('user-1/2026-06-23 Stockholm - Gojira', tho823OldSidecar(files));
    await tho823WriteSidecar('user-1/2026-06-23 Stockholm - Gojira (2)', tho823OldSidecar(files));
    prisma.concertMedia.findMany.mockResolvedValue([
      { rel_path: 'user-1/2026-06-23 Stockholm - Gojira/IMG_1.jpg' },
      { rel_path: 'user-1/2026-06-23 Stockholm - Gojira/IMG_2.jpg' },
      { rel_path: 'user-1/2026-06-23 Stockholm - Gojira (2)/IMG_1.jpg' },
    ]);

    const res = await tho823Move({ concert_id: THO823_RIGHT.id });
    await tho823Settle();

    expect(res.status).toBe(200);
    expect(prisma.concertMedia.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { attendance_id: 42 } }));
    for (const dir of ['user-1/2026-06-23 Stockholm - Gojira', 'user-1/2026-06-23 Stockholm - Gojira (2)']) {
      // What a rebuild matches a folder to its attendance by is (user_id,
      // concert_id); a stale concert_id would send the files back.
      expect(await tho823ReadSidecar(dir)).toEqual({
        ...tho823OldSidecar(files),
        concert_id: THO823_RIGHT.id,
        concert: { date: '2026-06-24', venue: 'Fållan', city: 'Stockholm', country: 'SE' },
      });
    }
  });

  it('refuses a concert the list already has with 409, and changes nothing', async () => {
    tho823Attending.set(THO823_RIGHT.id, { id: 43 });
    prisma.concertAttendance.updateMany.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));
    await tho823WriteSidecar('user-1/night', tho823OldSidecar([]));
    prisma.concertMedia.findMany.mockResolvedValue([{ rel_path: 'user-1/night/IMG_1.jpg' }]);

    const res = await tho823Move({ concert_id: THO823_RIGHT.id });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('You already have that show in your list.');
    expect(prisma.concertMedia.findMany).not.toHaveBeenCalled();
    expect((await tho823ReadSidecar('user-1/night')).concert_id).toBe(THO823_FROM);
  });

  it('refuses a setlist.fm show already in the list before asking setlist.fm', async () => {
    prisma.concert.findUnique.mockImplementation(async ({ where }) => (
      where.event_id === 'sfm_63de4613' ? { id: THO823_RIGHT.id } : null
    ));
    tho823Attending.set(THO823_RIGHT.id, { id: 43 });

    const res = await tho823Move({ setlistfm_id: '63de4613', band_id: 3 });

    expect(res.status).toBe(409);
    expect(setlistFm.fetchSetlistById).not.toHaveBeenCalled();
    expect(prisma.concert.upsert).not.toHaveBeenCalled();
    expect(prisma.concertAttendance.updateMany).not.toHaveBeenCalled();
  });

  it('makes the sfm_ row from setlist.fm, as from-setlist does, and moves onto it', async () => {
    const res = await tho823Move({
      setlistfm_id: '63de4613', band_id: 3,
      // Ignored, as from-setlist ignores it: nothing the client says about
      // the show reaches the shared row.
      date: '01-01-2030', venue: 'Somewhere else',
    });
    await tho823Settle();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ attendance_id: 42, concert_id: THO823_RIGHT.id });
    expect(setlistFm.fetchSetlistById).toHaveBeenCalledWith('63de4613');
    expect(prisma.concert.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { event_id: 'sfm_63de4613' },
      create: expect.objectContaining({ venue: 'Fållan', concert_date: new Date('2026-06-24T12:00:00Z') }),
    }));
    expect(prisma.concertAttendance.updateMany).toHaveBeenCalledWith({
      where: { id: 42, concert_id: THO823_FROM }, data: { concert_id: THO823_RIGHT.id },
    });
  });

  it('refuses a setlist.fm show that has not happened yet, as from-setlist does', async () => {
    setlistFm.fetchSetlistById.mockResolvedValue({ ...THO823_SETLIST, eventDate: '01-01-2099' });

    const res = await tho823Move({ setlistfm_id: '63de4613', band_id: 3 });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('That show has not happened yet');
    expect(prisma.concertAttendance.updateMany).not.toHaveBeenCalled();
  });

  it('puts concert_id and the sidecars back when a sidecar cannot be written', async () => {
    await tho823WriteSidecar('user-1/a', tho823OldSidecar([]));
    // A sidecar this build cannot read stops the rewrite partway: the first
    // folder has already been changed by then.
    await tho823WriteSidecar('user-1/b', { ...tho823OldSidecar([]), version: 99 });
    prisma.concertMedia.findMany.mockResolvedValue([
      { rel_path: 'user-1/a/IMG_1.jpg' }, { rel_path: 'user-1/b/IMG_2.jpg' },
    ]);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await tho823Move({ concert_id: THO823_RIGHT.id });

    expect(res.status).toBe(500);
    expect(prisma.concertAttendance.updateMany.mock.calls.map((c) => c[0].data)).toEqual([
      { concert_id: THO823_RIGHT.id }, { concert_id: THO823_FROM },
    ]);
    expect(await tho823ReadSidecar('user-1/a')).toEqual(tho823OldSidecar([]));
  });

  // The revert is conditional on the concert this request moved the row to.
  // Matched on the id alone, it would undo a move that landed in between and
  // point the row back at a show neither request now means.
  it('reverts the row only from the concert it moved it to', async () => {
    await tho823WriteSidecar('user-1/a', { ...tho823OldSidecar([]), version: 99 });
    prisma.concertMedia.findMany.mockResolvedValue([{ rel_path: 'user-1/a/IMG_1.jpg' }]);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await tho823Move({ concert_id: THO823_RIGHT.id });

    expect(res.status).toBe(500);
    expect(prisma.concertAttendance.updateMany.mock.calls[1][0]).toEqual({
      where: { id: 42, concert_id: THO823_RIGHT.id }, data: { concert_id: THO823_FROM },
    });
    expect(res.body.error).toBe('Could not update the photo folders; nothing was changed');
  });

  // A revert that did not take (the row moved meanwhile, or the update threw)
  // used to be logged as a plain sidecar error and answered "nothing was
  // changed". Disk and Postgres may disagree then, so it is said out loud.
  it('says so, and logs one line naming the attendance, when the revert does not take', async () => {
    await tho823WriteSidecar('user-1/a', tho823OldSidecar([]));
    await tho823WriteSidecar('user-1/b', { ...tho823OldSidecar([]), version: 99 });
    prisma.concertMedia.findMany.mockResolvedValue([
      { rel_path: 'user-1/a/IMG_1.jpg' }, { rel_path: 'user-1/b/IMG_2.jpg' },
    ]);
    prisma.concertAttendance.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    const tho823RevertLog = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await tho823Move({ concert_id: THO823_RIGHT.id });

    expect(res.status).toBe(500);
    expect(res.body.error).not.toMatch(/nothing was changed/);
    const restoreLines = tho823RevertLog.mock.calls.filter(([line]) => String(line).includes('RESTORE FAILED'));
    expect(restoreLines).toHaveLength(1);
    expect(restoreLines[0][0]).toMatch(/attendance 42 \(concert 99 -> 77\): row NOT restored/);
  });

  // The row going back is not enough: a photo folder whose sidecar still
  // names the new concert hands its files to it on the next rebuild, so that
  // answer must not say "nothing was changed" either.
  it('says so when a photo folder will not go back even though the row did', async () => {
    await tho823WriteSidecar('user-1/a', tho823OldSidecar([]));
    await tho823WriteSidecar('user-1/b', { ...tho823OldSidecar([]), version: 99 });
    prisma.concertMedia.findMany.mockResolvedValue([
      { rel_path: 'user-1/a/IMG_1.jpg' }, { rel_path: 'user-1/b/IMG_2.jpg' },
    ]);
    // Once folder a has been rewritten and b has refused, a is made
    // unreadable too, so its restore fails while the row's revert matches.
    // Done synchronously inside the log of the rewrite failing, which the
    // route writes just before it starts the undo.
    const tho823StuckFolder = join(tho823Root, 'archive', 'user-1/a', 'concert-media.json');
    const tho823RevertLog = vi.spyOn(console, 'error').mockImplementation((line) => {
      if (String(line).includes('could not rewrite a sidecar')) {
        const rewritten = JSON.parse(readFileSync(tho823StuckFolder, 'utf8'));
        writeFileSync(tho823StuckFolder, JSON.stringify({ ...rewritten, version: 99 }));
      }
    });

    const res = await tho823Move({ concert_id: THO823_RIGHT.id });

    expect(res.status).toBe(500);
    expect(res.body.error).not.toMatch(/nothing was changed/);
    const restoreLine = tho823RevertLog.mock.calls.find(([line]) => String(line).includes('RESTORE FAILED'));
    expect(restoreLine[0]).toMatch(/row restored; sidecars not restored: .*user-1\/a/);
  });

  // The THO-895 guard that refused this is gone: since #50, sharing the
  // show's new night never widens a link spanning two nights
  // (albumLinkForNight), so the move needs no album check of its own.
  it('moves a show its album link shares with other shows, asking nothing of album links', async () => {
    const res = await tho823Move({ concert_id: THO823_RIGHT.id });
    await tho823Settle();

    expect(res.status).toBe(200);
    expect(prisma.mediaAlbumShareLink.findMany).not.toHaveBeenCalled();
  });

  it('refuses a concert with no date yet, which uploads and the band page refuse too', async () => {
    prisma.concert.findUnique.mockResolvedValue({ ...THO823_RIGHT, concert_date: null });

    const res = await tho823Move({ concert_id: THO823_RIGHT.id });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('This show has no confirmed date yet');
    expect(prisma.concertAttendance.updateMany).not.toHaveBeenCalled();
  });

  // Still to come, the row is a Going row, and the next sync's movedFields can
  // move its date without touching the photo folders.
  it('refuses a concert still to come for a show with photos, and allows it for one without', async () => {
    const tho823Future = { ...THO823_RIGHT, concert_date: new Date(Date.now() + 30 * 24 * 3600 * 1000) };
    prisma.concert.findUnique.mockResolvedValue(tho823Future);
    prisma.concertMedia.count.mockResolvedValue(2);

    const refused = await tho823Move({ concert_id: THO823_RIGHT.id });
    expect(refused.status).toBe(400);
    expect(prisma.concertMedia.count).toHaveBeenCalledWith({ where: { attendance_id: 42 } });
    expect(prisma.concertAttendance.updateMany).not.toHaveBeenCalled();

    prisma.concertMedia.count.mockResolvedValue(0);
    const allowed = await tho823Move({ concert_id: THO823_RIGHT.id });
    await tho823Settle();
    expect(allowed.status).toBe(200);
  });

  // Counted before the lock, an upload could add photos between the count and
  // the move, and the future-target rule would let them drift.
  it('counts the photos under the show\'s lock, after any upload holding it', async () => {
    const { acquire: acquireTho823 } = createRequire(import.meta.url)('../../utils/serialQueue.js');
    prisma.concert.findUnique.mockResolvedValue({ ...THO823_RIGHT, concert_date: new Date(Date.now() + 30 * 24 * 3600 * 1000) });
    prisma.concertMedia.count.mockResolvedValue(1);
    const releaseUpload = await acquireTho823('attendance:42');
    let pending;
    try {
      pending = tho823Move({ concert_id: THO823_RIGHT.id }).then((r) => r);
      await vi.waitFor(() => expect(prisma.concert.findUnique).toHaveBeenCalled());
      await tho823Settle();
      expect(prisma.concertMedia.count).not.toHaveBeenCalled();
    } finally {
      releaseUpload();
    }
    expect((await pending).status).toBe(400);
    expect(prisma.concertMedia.count).toHaveBeenCalledTimes(1);
  });

  // Two moves at once: the second, which read the row before the first
  // changed it, moves nothing and says so, rather than rewrite (or on a
  // failure put back) sidecars for a concert it never saw.
  it('answers 409 when the show was moved by another request since it was read', async () => {
    prisma.concertAttendance.updateMany.mockResolvedValue({ count: 0 });
    await tho823WriteSidecar('user-1/night', tho823OldSidecar([]));
    prisma.concertMedia.findMany.mockResolvedValue([{ rel_path: 'user-1/night/IMG_1.jpg' }]);

    const res = await tho823Move({ concert_id: THO823_RIGHT.id });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('This show was just changed. Reload it and try again.');
    expect(prisma.concertAttendance.updateMany).toHaveBeenCalledWith({
      where: { id: 42, concert_id: THO823_FROM }, data: { concert_id: THO823_RIGHT.id },
    });
    expect(prisma.concertMedia.findMany).not.toHaveBeenCalled();
    expect((await tho823ReadSidecar('user-1/night')).concert_id).toBe(THO823_FROM);
  });

  // Another request added the setlist.fm show between the pre-check and the
  // update: the unique key catches it, as on the concert_id form.
  it('refuses with 409 when the setlist.fm show was added to the list since it checked', async () => {
    prisma.concertAttendance.updateMany.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));

    const res = await tho823Move({ setlistfm_id: '63de4613', band_id: 3 });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('You already have that show in your list.');
    expect(prisma.concertMedia.findMany).not.toHaveBeenCalled();
  });

  // express-validator checks a list one element at a time: [] passed isInt
  // and reached Prisma as NaN.
  it.each([
    ['an empty list for concert_id', { concert_id: [] }],
    ['a list for concert_id', { concert_id: [77] }],
    ['a list for band_id', { setlistfm_id: '63de4613', band_id: [] }],
    ['a list for setlistfm_id', { setlistfm_id: ['63de4613'], band_id: 3 }],
  ])('refuses %s with 400', async (_, body) => {
    const res = await tho823Move(body);

    expect(res.status).toBe(400);
    expect(prisma.concertAttendance.updateMany).not.toHaveBeenCalled();
  });

  it('answers the same show with 200 and writes nothing', async () => {
    prisma.concert.findUnique.mockResolvedValue({ ...THO823_RIGHT, id: THO823_FROM });

    const res = await tho823Move({ concert_id: THO823_FROM });

    expect(res.status).toBe(200);
    expect(prisma.concertAttendance.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ['neither form', {}],
    ['both forms', { concert_id: 77, setlistfm_id: '63de4613', band_id: 3 }],
    ['a setlist without its band', { setlistfm_id: '63de4613' }],
    ['an id that could steer the request elsewhere on setlist.fm', { setlistfm_id: '../artist/x', band_id: 3 }],
  ])('refuses %s with 400', async (_, body) => {
    const res = await tho823Move(body);

    expect(res.status).toBe(400);
    expect(prisma.concertAttendance.updateMany).not.toHaveBeenCalled();
  });

  it('answers 404 for a show not in the list, and for a concert that does not exist', async () => {
    tho823Attending.clear();
    expect((await tho823Move({ concert_id: THO823_RIGHT.id })).status).toBe(404);

    tho823Attending.set(THO823_FROM, { id: 42 });
    expect((await tho823Move({ concert_id: 12345 })).status).toBe(404);
    expect(prisma.concertAttendance.updateMany).not.toHaveBeenCalled();
  });
});

describe('POST /wishlists', () => {
  const create = () => request(app).post('/wishlists').set(...authHeader({ id: 'user-1' })).send({ name: 'My Wishlist' });

  // These spend the shared write limiter too; see the sweep above.
  afterAll(async () => {
    const { rateLimit } = createRequire(import.meta.url)('./wishlists/shared.js');
    for (const ip of ['::ffff:127.0.0.1', '127.0.0.1', '::1']) await rateLimit.resetKey(ip);
  });

  it('makes a wishlist for an account that has none', async () => {
    prisma.wishlist.findUnique.mockResolvedValue(null);
    prisma.wishlist.create.mockResolvedValue({ id: 5, user_id: 'user-1', bands: [] });

    const res = await create();

    expect(res.status).toBe(201);
    expect(res.body.id).toBe(5);
  });

  it('hands back the one you have rather than making another', async () => {
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1', bands: [] });

    const res = await create();

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(7);
    expect(prisma.wishlist.create).not.toHaveBeenCalled();
  });

  it('answers the loser of two overlapping creates with the wishlist the winner made', async () => {
    // Both read "none yet" before either wrote; user_id is unique, so the
    // second insert fails. That was a 500 on a wishlist that existed.
    prisma.wishlist.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 5, user_id: 'user-1', bands: [] });
    prisma.wishlist.create.mockRejectedValue(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }));

    const res = await create();

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(5);
  });

  it('still fails a create that broke for any other reason', async () => {
    prisma.wishlist.findUnique.mockResolvedValue(null);
    prisma.wishlist.create.mockRejectedValue(new Error('connection lost'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await create();

    expect(res.status).toBe(500);
  });
});

describe('PUT /wishlists/:id/discord-webhook (THO-1110)', () => {
  // A webhook URL lets anyone post to that channel as the bot, and until this
  // route only an admin could change one after the wishlist was made.
  const VALID_HOOK_THO1110 = 'https://discord.com/api/webhooks/123/abc-DEF_9';
  const putWebhookTho1110 = (body, user = { id: 'user-1', role: 'USER' }) =>
    request(app).put('/wishlists/7/discord-webhook').set(...authHeader(user)).send(body);

  // These spend the shared write limiter; without a reset the describes after
  // this one start answering 429.
  const resetWriteLimitTho1110 = async () => {
    const { rateLimit } = createRequire(import.meta.url)('./wishlists/shared.js');
    for (const ip of ['::ffff:127.0.0.1', '127.0.0.1', '::1']) await rateLimit.resetKey(ip);
  };
  beforeEach(resetWriteLimitTho1110);
  afterAll(resetWriteLimitTho1110);

  it('lets a user point their own wishlist at a new webhook, and answers only whether one is set', async () => {
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1' });
    prisma.wishlist.update.mockResolvedValue({ id: 7, name: 'Mine', user_id: 'user-1', discord_webhook: VALID_HOOK_THO1110, bands: [] });

    const res = await putWebhookTho1110({ discord_webhook: VALID_HOOK_THO1110 });

    expect(res.status).toBe(200);
    expect(prisma.wishlist.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 7 },
      data: { discord_webhook: VALID_HOOK_THO1110 },
    }));
    expect(res.body.has_discord_webhook).toBe(true);
    expect(res.body).not.toHaveProperty('discord_webhook');
    expect(JSON.stringify(res.body)).not.toContain('webhooks/');
  });

  it('clears the webhook when sent null', async () => {
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1' });
    prisma.wishlist.update.mockResolvedValue({ id: 7, name: 'Mine', user_id: 'user-1', discord_webhook: null, bands: [] });

    const res = await putWebhookTho1110({ discord_webhook: null });

    expect(res.status).toBe(200);
    expect(prisma.wishlist.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 7 },
      data: { discord_webhook: null },
    }));
    expect(res.body.has_discord_webhook).toBe(false);
  });

  it("answers 404 for someone else's wishlist, admin included, and changes nothing", async () => {
    // 404 rather than the 403 the other id routes give, so a stranger cannot
    // tell an id that exists from one that does not on the route that decides
    // where the server posts. No admin exception either.
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-2' });

    for (const role of ['USER', 'ADMIN']) {
      const res = await putWebhookTho1110({ discord_webhook: VALID_HOOK_THO1110 }, { id: 'user-1', role });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'Wishlist not found.' });
    }
    expect(prisma.wishlist.update).not.toHaveBeenCalled();
  });

  it('answers 404 for a wishlist that does not exist', async () => {
    prisma.wishlist.findUnique.mockResolvedValue(null);

    const res = await putWebhookTho1110({ discord_webhook: VALID_HOOK_THO1110 });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Wishlist not found.' });
    expect(prisma.wishlist.update).not.toHaveBeenCalled();
  });

  it('refuses a URL that is not a Discord webhook, which is the SSRF guard', async () => {
    // The server POSTs to this URL from /wishlists/notify, so anything but
    // Discord's own host and path would let a user aim it inside the network.
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1' });

    for (const discord_webhook of [
      'http://169.254.169.254/latest/meta-data/',
      'https://discord.com.evil.example/api/webhooks/1/a',
      '',
    ]) {
      const res = await putWebhookTho1110({ discord_webhook });
      expect(res.status).toBe(400);
    }
    expect(prisma.wishlist.update).not.toHaveBeenCalled();
  });

  it('refuses a body without discord_webhook rather than clearing it', async () => {
    // Only an explicit null clears: a client that dropped the field must not
    // silently wipe a working webhook.
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1' });

    const res = await putWebhookTho1110({});

    expect(res.status).toBe(400);
    expect(prisma.wishlist.update).not.toHaveBeenCalled();
  });
});

describe('POST /wishlists/:id/bands', () => {
  // The router's own copy of band creation — see the from-setlist tests.
  const bandCreate = createRequire(import.meta.url)('../../utils/bandCreate.js');

  beforeEach(() => {
    delete process.env.CALLBACK_URL;
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1' });
    prisma.wishlistBandReference.findFirst.mockResolvedValue(null);
    prisma.wishlistBandReference.create.mockResolvedValue({});
  });

  const add = (body) => request(app).post('/wishlists/7/bands').set(...authHeader({ id: 'user-1' })).send(body);

  it('creates the band in-process, with no CALLBACK_URL needed', async () => {
    // This was the API calling itself over HTTP at CALLBACK_URL.
    vi.spyOn(bandCreate, 'createBand').mockResolvedValue({ band: { id: 50, name: 'Gojira' }, warning: null });

    const res = await add({ name: '  Gojira ', tier: 'LOVE' });

    expect(res.status).toBe(201);
    expect(bandCreate.createBand).toHaveBeenCalledWith('Gojira');
    expect(prisma.wishlistBandReference.create).toHaveBeenCalledWith({
      data: { wishlist_id: 7, band_id: 50, tier: 'LOVE' },
    });
  });

  it('links the band that already exists', async () => {
    vi.spyOn(bandCreate, 'createBand').mockRejectedValue(new bandCreate.BandExistsError({ id: 92, name: 'Gojira' }));

    const res = await add({ name: 'Gojira' });

    expect(res.status).toBe(201);
    expect(res.body.band.id).toBe(92);
  });

  it('says so when the band is already on the wishlist', async () => {
    vi.spyOn(bandCreate, 'createBand').mockRejectedValue(new bandCreate.BandExistsError({ id: 92, name: 'Gojira' }));
    prisma.wishlistBandReference.findFirst.mockResolvedValue({ id: 1 });

    const res = await add({ name: 'Gojira' });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already on this wishlist/);
  });

  it('answers a double tap with the same conflict, not a 500', async () => {
    // Both requests passed the "already on it?" read before either wrote.
    vi.spyOn(bandCreate, 'createBand').mockRejectedValue(new bandCreate.BandExistsError({ id: 92, name: 'Gojira' }));
    prisma.wishlistBandReference.create.mockRejectedValue(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }));

    const res = await add({ name: 'Gojira' });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already on this wishlist/);
  });

  it('answers 400 when band creation refuses the name as too long, and links nothing (THO-971)', async () => {
    vi.spyOn(bandCreate, 'createBand').mockRejectedValue(new bandCreate.BandNameTooLongError());

    const res = await add({ name: 'Gojira' });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'name must be at most 200 characters' });
    expect(prisma.wishlistBandReference.create).not.toHaveBeenCalled();
  });

  it('refuses a 201-character name before any band is read (THO-971)', async () => {
    const res = await add({ name: `  ${'a'.repeat(201)}  ` });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'name must be at most 200 characters' });
    expect(prisma.band.findMany).not.toHaveBeenCalled();
    expect(prisma.wishlistBandReference.create).not.toHaveBeenCalled();
  });

  it('answers 404 for a Ticketmaster id no band has', async () => {
    vi.spyOn(bandCreate, 'createBand');
    prisma.band.findUnique.mockResolvedValue(null);

    const res = await add({ ticketmaster_id: 'K8vZ917G' });

    expect(res.status).toBe(404);
    expect(bandCreate.createBand).not.toHaveBeenCalled();
  });
});

describe('wishlist ids that are not numbers', () => {
  it('answer 400 rather than reaching Prisma as NaN', async () => {
    for (const path of [
      '/wishlists/abc', '/wishlists/abc/new', '/wishlists/abc/recent-concerts',
      '/wishlists/abc/attendance', '/wishlists/abc/calendar-token',
    ]) {
      const res = await request(app).get(path).set(...authHeader({ id: 'user-1' }));
      expect(res.status).toBe(400);
    }
    expect(prisma.wishlist.findUnique).not.toHaveBeenCalled();
  });
});

describe('GET /wishlists/:id with a date window', () => {
  it('asks the database for the window rather than reading every concert ever', async () => {
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1', bands: [] });
    prisma.band.findMany.mockResolvedValue([]);
    prisma.concertAttendance.findMany.mockResolvedValue([]);

    await request(app)
      .get('/wishlists/7')
      .query({ start_date: '2026-10-01', end_date: '2026-10-07', countries: 'SE,NO' })
      .set(...authHeader({ id: 'user-1' }));

    const { select } = prisma.band.findMany.mock.calls[0][0];
    expect(select.concerts.where.concert_rel).toEqual({
      concert_date: { gte: new Date('2026-10-01'), lte: new Date('2026-10-07T23:59:59.999Z') },
      country: { in: ['SE', 'NO'] },
    });
  });

  it('ends the window at the end of the UTC day, whatever zone the server is in', async () => {
    // concert_date files a show under its UTC day, so that is the day the
    // window has to close on. Worked out in local time, a server in Stockholm
    // closed it two hours early and lost the evening's shows.
    const zone = process.env.TZ;
    process.env.TZ = 'Europe/Stockholm';
    try {
      prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1', bands: [] });
      prisma.band.findMany.mockResolvedValue([]);
      prisma.concertAttendance.findMany.mockResolvedValue([]);

      await request(app)
        .get('/wishlists/7')
        .query({ start_date: '2026-10-01', end_date: '2026-10-07' })
        .set(...authHeader({ id: 'user-1' }));

      const { where } = prisma.band.findMany.mock.calls[0][0].select.concerts;
      expect(where.concert_rel.concert_date.lte).toEqual(new Date('2026-10-07T23:59:59.999Z'));
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  const windowArgsTho965 = async (query) => {
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1', bands: [] });
    prisma.band.findMany.mockResolvedValue([]);
    prisma.concertAttendance.findMany.mockResolvedValue([]);
    const res = await request(app).get('/wishlists/7').query(query).set(...authHeader({ id: 'user-1' }));
    expect(res.status).toBe(200);
    return prisma.band.findMany.mock.calls[0][0].select.concerts.where.concert_rel;
  };

  it('honours a start date by itself, which used to read every show ever (THO-965)', async () => {
    // Clearing the end field on the map ("from 1 June onwards") sent one bound,
    // and one bound used to mean no window at all.
    expect(await windowArgsTho965({ start_date: '2026-06-01' })).toEqual({
      concert_date: { gte: new Date('2026-06-01T00:00:00.000Z') },
    });
  });

  it('honours an end date by itself, closing at the end of that UTC day', async () => {
    expect(await windowArgsTho965({ end_date: '2026-06-30' })).toEqual({
      concert_date: { lte: new Date('2026-06-30T23:59:59.999Z') },
    });
  });

  it('reads only upcoming shows from the start of yesterday in UTC when no window is given', async () => {
    // Never the whole history. Yesterday, not today: concert_date is filed under
    // its UTC day, and for anyone west of UTC today is still yesterday there.
    // Only Date is faked, so supertest's timers keep running.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-14T10:00:00Z'));
    try {
      expect(await windowArgsTho965({})).toEqual({
        concert_date: { gte: new Date('2026-11-13T00:00:00.000Z') },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats a bound that does not parse as absent', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-14T10:00:00Z'));
    try {
      expect(await windowArgsTho965({ start_date: 'not-a-date', end_date: '2026-06-30' })).toEqual({
        concert_date: { lte: new Date('2026-06-30T23:59:59.999Z') },
      });
      vi.clearAllMocks();
      // Both unparsable: the upcoming default, not everything.
      expect(await windowArgsTho965({ start_date: 'soon', end_date: 'later' })).toEqual({
        concert_date: { gte: new Date('2026-11-13T00:00:00.000Z') },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the countries alongside a single bound', async () => {
    expect(await windowArgsTho965({ start_date: '2026-06-01', countries: 'SE,NO' })).toEqual({
      concert_date: { gte: new Date('2026-06-01T00:00:00.000Z') },
      country: { in: ['SE', 'NO'] },
    });
  });
});

describe('GET /wishlists/:id reads only what it sends (THO-965)', () => {
  const SETLIST_THO965 = { songs: [{ name: 'Deliverance', tape: false }] };
  const showTho965 = {
    concert_rel: {
      id: 10, name: null, city: 'Stockholm', country: 'SE', venue: 'Slakthuset',
      concert_date: new Date('2026-12-01'), metadata: null, latitude: '59.3', longitude: '18.0',
      on_sale: true, ticket_sale_start: null, price_min: null, price_max: null, price_currency: null,
      sold_out: false, festival: false, source: 'songkick', url: null, weather: null, reachable: null,
      city_rel: null, bands: [{ band_rel: { id: 1, name: 'Opeth' } }],
    },
  };

  beforeEach(() => {
    prisma.wishlist.findUnique.mockResolvedValue({
      id: 7, user_id: 'user-1', name: 'My Wishlist',
      bands: [
        { band_id: 1, tier: 'LOVE', band_rel: { id: 1, name: 'Opeth', MBID: null, songkick_url: null, bandsintown_url: null } },
        { band_id: 2, tier: 'LIKE', band_rel: { id: 2, name: 'Tool', MBID: null, songkick_url: null, bandsintown_url: null } },
      ],
    });
    prisma.band.findMany.mockImplementation(async ({ select }) => (select.setlist
      ? [{ id: 1, setlist: SETLIST_THO965 }]
      : [{ id: 1, name: 'Opeth', concerts: [showTho965] }, { id: 2, name: 'Tool', concerts: [] }]));
    prisma.concertAttendance.findMany.mockResolvedValue([]);
  });

  it('does not load every wishlist band\'s stored setlist with the wishlist', async () => {
    await request(app).get('/wishlists/7').set(...authHeader({ id: 'user-1' }));
    const { include } = prisma.wishlist.findUnique.mock.calls[0][0];
    expect(include.bands.include.band_rel).toEqual({
      select: { id: true, name: true, MBID: true, songkick_url: true, bandsintown_url: true },
    });
  });

  it('does not read the per-show setlist off the concert links', async () => {
    await request(app).get('/wishlists/7').set(...authHeader({ id: 'user-1' }));
    const { concerts } = prisma.band.findMany.mock.calls[0][0].select;
    expect(concerts).not.toHaveProperty('include');
    expect(Object.keys(concerts.select)).toEqual(['concert_rel']);
    expect(concerts.select.concert_rel.select.bands).toEqual({
      select: { band_rel: { select: { name: true, id: true } } },
    });
  });

  it('fetches setlists only for the bands with a show, and still sends them on the band', async () => {
    const res = await request(app).get('/wishlists/7').set(...authHeader({ id: 'user-1' }));
    expect(prisma.band.findMany).toHaveBeenCalledTimes(2);
    expect(prisma.band.findMany.mock.calls[1][0]).toEqual({
      where: { id: { in: [1] } },
      select: { id: true, setlist: true },
    });
    const byId = new Map(res.body.bands.map((b) => [b.id, b]));
    expect(byId.get(1).setlist).toEqual(SETLIST_THO965);
    expect(byId.get(2).setlist).toBeNull();
    expect(res.body.concerts[0].participating_bands).toEqual([{ id: 1, name: 'Opeth', tier: 'LOVE' }]);
  });

  it('skips the setlist read when no band has a show', async () => {
    prisma.band.findMany.mockImplementation(async () => [{ id: 1, name: 'Opeth', concerts: [] }]);
    const res = await request(app).get('/wishlists/7').set(...authHeader({ id: 'user-1' }));
    expect(res.status).toBe(200);
    expect(prisma.band.findMany).toHaveBeenCalledTimes(1);
    expect(res.body.bands.every((b) => b.setlist === null)).toBe(true);
  });
});

describe('GET /wishlists/:id/new', () => {
  it('moves the cursor only after everything it covers has been read', async () => {
    // Written first, a failure below it moved the cursor past concerts nobody
    // had been shown.
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1', last_active_at: null, bands: [{ band_id: 1 }] });
    prisma.concertBandReference.findMany.mockRejectedValue(new Error('connection lost'));

    const res = await request(app).get('/wishlists/7/new').set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(500);
    expect(prisma.wishlist.update).not.toHaveBeenCalled();
    expect(prisma.wishlist.updateMany).not.toHaveBeenCalled();
  });

  it('asks only for shows still to come, or not yet dated', async () => {
    // A show imported from setlist.fm history is a row created today with a
    // date years back. Filtered on created_at alone, it came back as news.
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1', last_active_at: null, bands: [{ band_id: 1 }] });
    prisma.concertBandReference.findMany.mockResolvedValue([]);
    prisma.wishlist.updateMany.mockResolvedValue({ count: 1 });

    const res = await request(app).get('/wishlists/7/new').set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(200);
    const { concert_rel: filter } = prisma.concertBandReference.findMany.mock.calls[0][0].where;
    const from = filter.OR.find((clause) => clause.concert_date?.gte).concert_date.gte;
    expect(from.toISOString()).toBe(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
    expect(filter.OR).toContainEqual({ concert_date: null });
  });

  it('carries the rest of the bill, for the show it pins on the map', async () => {
    prisma.concert.findMany.mockResolvedValue([]);
    // A show outside the map's dates is pinned from this copy, and the popup
    // reads every act you don't follow from metadata. Without it, Palaye Royale
    // at COS Torwar showed only Badflower, the one band linked to the show.
    const show = {
      id: 14000, created_at: new Date('2026-10-03'), name: 'Palaye Royale', city: 'Warsaw', country: 'PL',
      venue: 'COS Torwar', concert_date: new Date('2027-03-09T19:00:00Z'), source: 'songkick',
      metadata: '["Palaye Royale","Badflower","Winiary Bookings"]',
      bands: [{ band_rel: { id: 128, name: 'Badflower' } }],
    };
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1', last_active_at: null, bands: [{ band_id: 128 }] });
    prisma.concertBandReference.findMany.mockResolvedValue([{ band_rel: { name: 'Badflower' }, concert_rel: show }]);
    prisma.wishlist.updateMany.mockResolvedValue({ count: 1 });

    const res = await request(app).get('/wishlists/7/new').set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(200);
    const { select } = prisma.concertBandReference.findMany.mock.calls[0][0].include.concert_rel;
    expect(select).toMatchObject({ metadata: true, source: true });
    expect(res.body.concerts[0]).toMatchObject({ metadata: show.metadata, source: 'songkick' });
  });
});

describe('peeking at /new and acknowledging it (THO-802)', () => {
  const peekShowTho802 = {
    id: 14001, created_at: new Date('2026-11-08T10:00:00Z'), name: 'Ghost', city: 'Oslo', country: 'NO',
    venue: 'Spektrum', concert_date: new Date('2027-03-12T19:00:00Z'), source: 'ticketmaster', metadata: null,
    bands: [{ band_rel: { id: 1, name: 'Ghost' } }],
  };

  it('leaves the cursor alone on a peek, and says when it looked', async () => {
    prisma.concert.findMany.mockResolvedValue([]);
    // Moving the cursor on load lost every update the user saw on the badge
    // but closed the tab without opening.
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1', last_active_at: null, bands: [{ band_id: 1 }] });
    prisma.concertBandReference.findMany.mockResolvedValue([{ band_rel: { name: 'Ghost' }, concert_rel: peekShowTho802 }]);

    const res = await request(app).get('/wishlists/7/new?peek=1').set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(200);
    expect(res.body.concerts).toHaveLength(1);
    expect(Date.parse(res.body.as_of)).not.toBeNaN();
    expect(prisma.wishlist.update).not.toHaveBeenCalled();
    expect(prisma.wishlist.updateMany).not.toHaveBeenCalled();
  });

  it('still moves the cursor without peek, for a client from before the split', async () => {
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1', last_active_at: null, bands: [{ band_id: 1 }] });
    prisma.concertBandReference.findMany.mockResolvedValue([]);
    prisma.wishlist.updateMany.mockResolvedValue({ count: 1 });

    const res = await request(app).get('/wishlists/7/new').set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(200);
    // Forward only: a slow read from an old client must not undo a newer
    // acknowledgement from another device.
    const asOf = new Date(res.body.as_of);
    expect(prisma.wishlist.updateMany).toHaveBeenCalledWith({
      where: { id: 7, OR: [{ last_active_at: null }, { last_active_at: { lt: asOf } }] },
      data: { last_active_at: asOf },
    });
    expect(prisma.wishlist.update).not.toHaveBeenCalled();
  });

  it('bounds the read at the time it answers with', async () => {
    // A concert inserted while the query runs is left for next time, rather
    // than shown now and again after the cursor moves to as_of.
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1', last_active_at: null, bands: [{ band_id: 1 }] });
    prisma.concertBandReference.findMany.mockResolvedValue([]);

    const res = await request(app).get('/wishlists/7/new?peek=1').set(...authHeader({ id: 'user-1' }));

    const { created_at } = prisma.concertBandReference.findMany.mock.calls[0][0].where.concert_rel;
    expect(created_at).toEqual({ gt: new Date(0), lte: new Date(res.body.as_of) });
  });

  it('moves the cursor to the peek it acknowledges, not to now', async () => {
    // A concert that arrived between the peek and the look was never shown;
    // moving to now would swallow it.
    const since = new Date('2026-11-01T00:00:00Z');
    const asOf = '2026-11-09T12:00:00.000Z';
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1', last_active_at: since, bands: [{ band_id: 1 }] });
    prisma.wishlist.updateMany.mockResolvedValue({ count: 1 });

    const res = await request(app).post('/wishlists/7/new/seen').send({ as_of: asOf }).set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ moved: true });
    expect(prisma.wishlist.updateMany).toHaveBeenCalledWith({
      where: { id: 7, last_active_at: since },
      data: { last_active_at: new Date(asOf) },
    });
    // Nothing is read or written for a feed any more (THO-1143).
    expect(prisma.concertBandReference.findMany).not.toHaveBeenCalled();
  });

  it('never moves the cursor backwards, so a stale tab cannot bring back cleared news', async () => {
    prisma.wishlist.findUnique.mockResolvedValue({
      id: 7, user_id: 'user-1', last_active_at: new Date('2026-11-09T12:00:00Z'), bands: [{ band_id: 1 }],
    });

    const res = await request(app).post('/wishlists/7/new/seen')
      .send({ as_of: '2026-11-05T00:00:00.000Z' }).set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ moved: false });
    expect(prisma.wishlist.updateMany).not.toHaveBeenCalled();
  });

  it('moves on from the cursor another device left when it lost the swap', async () => {
    // Phone acknowledges up to T1 while the laptop acknowledges up to T2. The
    // laptop's swap misses, it reads T1, and tries again from there.
    const t1 = new Date('2026-11-09T10:00:00Z');
    const t2 = '2026-11-09T12:00:00.000Z';
    prisma.wishlist.findUnique
      .mockResolvedValueOnce({ id: 7, user_id: 'user-1', last_active_at: null, bands: [{ band_id: 1 }] })
      .mockResolvedValueOnce({ last_active_at: t1 });
    prisma.wishlist.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    prisma.concertBandReference.findMany.mockResolvedValue([]);

    const res = await request(app).post('/wishlists/7/new/seen').send({ as_of: t2 }).set(...authHeader({ id: 'user-1' }));

    expect(res.body).toEqual({ moved: true });
    expect(prisma.wishlist.updateMany.mock.calls[1][0].where).toEqual({ id: 7, last_active_at: t1 });
  });

  it('stops when the other device already moved the cursor past this one', async () => {
    prisma.wishlist.findUnique
      .mockResolvedValueOnce({ id: 7, user_id: 'user-1', last_active_at: null, bands: [{ band_id: 1 }] })
      .mockResolvedValueOnce({ last_active_at: new Date('2026-11-09T13:00:00Z') });
    prisma.wishlist.updateMany.mockResolvedValueOnce({ count: 0 });

    const res = await request(app).post('/wishlists/7/new/seen')
      .send({ as_of: '2026-11-09T12:00:00.000Z' }).set(...authHeader({ id: 'user-1' }));

    expect(res.body).toEqual({ moved: false });
    expect(prisma.wishlist.updateMany).toHaveBeenCalledTimes(1);
  });

  it('never moves the cursor past now, whatever the client sends', async () => {
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1', last_active_at: null, bands: [{ band_id: 1 }] });
    prisma.wishlist.updateMany.mockResolvedValue({ count: 1 });
    prisma.concertBandReference.findMany.mockResolvedValue([]);

    const before = Date.now();
    await request(app).post('/wishlists/7/new/seen')
      .send({ as_of: '2999-01-01T00:00:00.000Z' }).set(...authHeader({ id: 'user-1' }));

    const written = prisma.wishlist.updateMany.mock.calls[0][0].data.last_active_at;
    expect(written.getTime()).toBeGreaterThanOrEqual(before);
    expect(written.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it.each(['2026-W45-1', '2026-313', '2026-02-30', 'yesterday', '2026-11-09T12:00:00'])('refuses as_of %s with a 400, not a 500', async (asOf) => {
    // isISO8601 alone passed week and ordinal dates that new Date() reads as
    // Invalid Date, which reached Prisma and answered 500.
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1', last_active_at: null, bands: [] });

    const res = await request(app).post('/wishlists/7/new/seen').send({ as_of: asOf }).set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(400);
    expect(prisma.wishlist.updateMany).not.toHaveBeenCalled();
  });

  it('refuses an acknowledgement without a time to acknowledge', async () => {
    const res = await request(app).post('/wishlists/7/new/seen').send({}).set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(400);
    expect(prisma.wishlist.updateMany).not.toHaveBeenCalled();
  });

  it('acknowledges only on your own wishlist', async () => {
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'someone-else', last_active_at: null, bands: [] });

    const res = await request(app).post('/wishlists/7/new/seen')
      .send({ as_of: '2026-11-09T12:00:00.000Z' }).set(...authHeader({ id: 'user-1' }));

    expect([403, 404]).toContain(res.status);
    expect(prisma.wishlist.updateMany).not.toHaveBeenCalled();
  });
});

describe('the Updates panel and one tour listed with different bills (THO-1359)', () => {
  const ref = (id, name) => ({ band: id, band_rel: { id, name } });
  const manchesterRow = (id, venue, bands) => ({
    id, name: 'Northlane', city: 'Manchester', country: 'GB', venue, metadata: null, source: 'bandsintown', sources: [],
    concert_date: new Date('2099-04-22'), url: null, festival: false, sold_out: false,
    created_at: new Date('2026-12-20'), latitude: '53.474', longitude: '-2.241', bands,
  });
  const glasgowRow = {
    ...manchesterRow(3, 'Garage', [ref(3, 'Cenobia')]), city: 'Glasgow', latitude: '55.866', longitude: '-4.268',
    concert_date: new Date('2099-04-21'),
  };
  const tourRows = [
    manchesterRow(1, 'Academy 2', [ref(2, 'Vana')]),
    manchesterRow(2, 'O2 Ritz', [ref(1, 'Northlane'), ref(3, 'Cenobia')]),
    glasgowRow,
  ];

  beforeEach(() => {
    prisma.wishlist.findUnique.mockResolvedValue({
      id: 7, user_id: 'user-1', last_active_at: null,
      bands: [{ band_id: 1, tier: 'LIKE' }, { band_id: 2, tier: 'LIKE' }, { band_id: 3, tier: 'LOVE' }],
    });
  });

  it('is one group in the feed, with the doubled night once', async () => {
    prisma.concert.findMany.mockResolvedValue(tourRows);

    const res = await request(app).get('/wishlists/7/recent-concerts').set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(200);
    expect(res.body.groups).toHaveLength(1);
    expect(res.body.groups[0]).toMatchObject({ count: 2 });
  });

  it('is the same group in /new, holding only followed bands with their tier', async () => {
    prisma.concert.findMany.mockResolvedValue([]);
    const withOpener = { ...glasgowRow, bands: [...glasgowRow.bands, ref(404, 'Some Opener')] };
    prisma.concertBandReference.findMany.mockResolvedValue(
      [tourRows[0], tourRows[1], withOpener].map((concert_rel) => ({ concert_rel })));

    const res = await request(app).get('/wishlists/7/new?peek=1').set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(200);
    // Untouched, for a client that still groups these itself.
    expect(res.body.concerts).toHaveLength(3);
    expect(res.body.groups).toHaveLength(1);
    expect(res.body.groups[0]).toMatchObject({ count: 2 });
    expect([...res.body.groups[0].bands].sort((a, b) => a.id - b.id)).toEqual([
      { id: 1, name: 'Northlane', tier: 'LIKE' }, { id: 2, name: 'Vana', tier: 'LIKE' }, { id: 3, name: 'Cenobia', tier: 'LOVE' },
    ]);
    const { select } = prisma.concertBandReference.findMany.mock.calls[0][0].include.concert_rel;
    expect(select.sources).toBe(true);
  });

  it('is one group in /new when the date linking the whole bill was seen before', async () => {
    const lastVisit = new Date('2026-12-15');
    prisma.wishlist.findUnique.mockResolvedValue({
      id: 7, user_id: 'user-1', last_active_at: lastVisit,
      bands: [{ band_id: 1, tier: 'LIKE' }, { band_id: 2, tier: 'LIKE' }, { band_id: 3, tier: 'LOVE' }],
    });
    const seenBefore = {
      id: 90, name: 'Northlane', metadata: null, festival: false, concert_date: new Date('2099-04-10'),
      bands: [ref(1, 'Northlane'), ref(2, 'Vana'), ref(3, 'Cenobia')],
    };
    prisma.concert.findMany.mockResolvedValue([seenBefore]);
    const vanaDate = { ...glasgowRow, id: 4, city: 'Leeds', latitude: '53.8', longitude: '-1.55', concert_date: new Date('2099-04-23'), bands: [ref(2, 'Vana')] };
    prisma.concertBandReference.findMany.mockResolvedValue([glasgowRow, vanaDate].map((concert_rel) => ({ concert_rel })));

    const res = await request(app).get('/wishlists/7/new?peek=1').set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(200);
    expect(res.body.groups).toHaveLength(1);
    // Only what is new is listed and counted.
    expect(res.body.groups[0].count).toBe(2);
    expect(res.body.groups[0].concerts.map((c) => c.id)).toEqual([3, 4]);
    const { where } = prisma.concert.findMany.mock.calls[0][0];
    expect(where.created_at).toEqual({ lte: lastVisit });
    expect(where.bands).toEqual({ some: { band: { in: [1, 2, 3] } } });
    // What a tour is told by; a mock hands it back whether it is asked for or not.
    expect(prisma.concert.findMany.mock.calls[0][0].select)
      .toMatchObject({ id: true, name: true, metadata: true, festival: true, concert_date: true });
    // Neither the bands' whole history nor acts the user does not follow.
    expect(where.concert_date.gte.toISOString()).toBe(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
    expect(prisma.concert.findMany.mock.calls[0][0].select.bands.where).toEqual({ band: { in: [1, 2, 3] } });
  });

  it('is one group in the feed when the date linking the whole bill is older than its window', async () => {
    const day = 24 * 60 * 60 * 1000;
    const vanaDate = {
      ...glasgowRow, id: 4, city: 'Leeds', latitude: '53.8', longitude: '-1.55',
      concert_date: new Date('2099-04-23'), bands: [ref(2, 'Vana')],
    };
    const filler = Array.from({ length: 298 }, (_, i) => ({
      ...glasgowRow, id: 1000 + i, name: null, created_at: new Date('2026-12-01'),
      concert_date: new Date(Date.UTC(2100, 0, 1) + i * day), bands: [ref(1, 'Northlane')],
    }));
    const newest = [glasgowRow, vanaDate, ...filler];
    const older = {
      id: 90, name: 'Northlane', metadata: null, festival: false, concert_date: new Date('2099-04-10'),
      bands: [ref(1, 'Northlane'), ref(2, 'Vana'), ref(3, 'Cenobia')],
    };
    prisma.concert.findMany.mockImplementation(async ({ take }) => (take ? newest.slice(0, take) : [older]));

    const res = await request(app).get('/wishlists/7/recent-concerts').set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(200);
    const tour = res.body.groups.filter((g) => g.concerts.some((c) => c.id === 3 || c.id === 4));
    expect(tour.map((g) => g.concerts.map((c) => c.id))).toEqual([[3, 4]]);
    const { where } = prisma.concert.findMany.mock.calls[1][0];
    expect(where.created_at).toEqual({ lte: new Date('2026-12-01') });
    expect(where.id).toEqual({ notIn: newest.map((c) => c.id) });
  });

  it('reads no older shows for the feed when its window held them all', async () => {
    prisma.concert.findMany.mockResolvedValue(tourRows);

    await request(app).get('/wishlists/7/recent-concerts').set(...authHeader({ id: 'user-1' }));

    expect(prisma.concert.findMany).toHaveBeenCalledTimes(1);
  });

  it('does not read the older shows when nothing is new', async () => {
    prisma.concertBandReference.findMany.mockResolvedValue([]);

    const res = await request(app).get('/wishlists/7/new?peek=1').set(...authHeader({ id: 'user-1' }));

    expect(res.body.groups).toEqual([]);
    expect(prisma.concert.findMany).not.toHaveBeenCalled();
  });

  it('caps neither the groups nor their shows in /new, which the badge counts', async () => {
    prisma.concert.findMany.mockResolvedValue([]);
    const bandIds = Array.from({ length: 31 }, (_, i) => i + 100);
    prisma.wishlist.findUnique.mockResolvedValue({
      id: 7, user_id: 'user-1', last_active_at: null, bands: bandIds.map((band_id) => ({ band_id, tier: 'LIKE' })),
    });
    const day = 24 * 60 * 60 * 1000;
    const showOf = (id, bandId, offset) => ({
      ...glasgowRow, id, name: null, concert_date: new Date(Date.UTC(2099, 0, 1) + offset * day),
      bands: [ref(bandId, `Band number ${bandId}`)],
    });
    const rows = [
      ...bandIds.map((bandId, i) => showOf(i + 1, bandId, i)),
      ...Array.from({ length: 51 }, (_, i) => showOf(i + 500, 100, i + 40)),
    ];
    prisma.concertBandReference.findMany.mockResolvedValue(rows.map((concert_rel) => ({ concert_rel })));

    const res = await request(app).get('/wishlists/7/new?peek=1').set(...authHeader({ id: 'user-1' }));

    expect(res.body.groups).toHaveLength(31);
    expect(res.body.groups.find((g) => g.key === '100').concerts).toHaveLength(52);
  });
});

describe('GET /wishlists/:id/recent-concerts', () => {
  it('says which shows have sold out', async () => {
    // The Updates panel marks them on the row. It is the only news a show
    // carries after it was announced, now that the panel has no activity log.
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1', bands: [{ band_id: 1, tier: 1 }] });
    prisma.concert.findMany.mockResolvedValue([{
      id: 10, name: null, city: 'Oslo', country: 'NO', venue: 'Spektrum',
      concert_date: new Date('2027-03-12'), url: null, festival: false, sold_out: true,
      created_at: new Date('2026-09-01'), latitude: null, longitude: null,
      bands: [{ band_rel: { id: 1, name: 'Ghost' } }],
    }]);

    const res = await request(app).get('/wishlists/7/recent-concerts').set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(200);
    expect(prisma.concert.findMany.mock.calls[0][0].select.sold_out).toBe(true);
    expect(res.body.groups[0].concerts[0].sold_out).toBe(true);
  });

  it('lists a show tonight with no start time (THO-1314)', async () => {
    // Stored at 00:00Z of its day; a lower bound of "now" drops it all day.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-23T18:00:00Z'));
      const tonight = new Date('2026-12-23T00:00:00Z');
      prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1', bands: [{ band_id: 1, tier: 1 }] });
      prisma.concert.findMany.mockImplementation(async ({ where }) => (
        where.concert_date && tonight >= where.concert_date.gte
          ? [{
            id: 9, name: null, city: 'Oslo', country: 'NO', venue: 'Spektrum',
            concert_date: tonight, url: null, festival: false, sold_out: false,
            created_at: new Date('2026-12-01'), latitude: null, longitude: null,
            bands: [{ band_rel: { id: 1, name: 'Ghost' } }],
          }]
          : []));

      const res = await request(app).get('/wishlists/7/recent-concerts').set(...authHeader({ id: 'user-1' }));

      expect(res.status).toBe(200);
      expect(res.body.groups[0].concerts.map((c) => c.id)).toEqual([9]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends what the map popup reads, as /new does', async () => {
    // "Show on map" pins a show from this feed exactly as it pins one from
    // /new, so the two must carry the same show: its bill, its listing, its
    // sale state and its price.
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1', bands: [{ band_id: 128, tier: 'LIKE' }] });
    prisma.concert.findMany.mockResolvedValue([]);

    const res = await request(app).get('/wishlists/7/recent-concerts').set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(200);
    expect(prisma.concert.findMany.mock.calls[0][0].select).toMatchObject({
      metadata: true, source: true, on_sale: true, ticket_sale_start: true,
      price_min: true, price_max: true, price_currency: true,
    });
  });

  it('sends every source that listed each show (THO-775)', async () => {
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1', bands: [{ band_id: 1, tier: 1 }] });
    prisma.concert.findMany.mockResolvedValue([{
      id: 11, name: null, city: 'Oslo', country: 'NO', venue: 'Spektrum',
      concert_date: new Date('2027-03-12'), url: null, festival: false, sold_out: false,
      created_at: new Date('2026-09-01'), latitude: null, longitude: null,
      source: 'songkick', sources: ['songkick', 'bandsintown'],
      bands: [{ band_rel: { id: 1, name: 'Ghost' } }],
    }]);

    const res = await request(app).get('/wishlists/7/recent-concerts').set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(200);
    expect(prisma.concert.findMany.mock.calls[0][0].select).toMatchObject({ source: true, sources: true });
    expect(res.body.groups[0].concerts[0]).toMatchObject({ source: 'songkick', sources: ['songkick', 'bandsintown'] });
  });
});

describe('the weekly recap', () => {
  // Served by a real socket, as the notify tests are: the recap posts through
  // axios required by CommonJS, which vi.mock cannot reach.
  let server;
  let received;
  let status;
  const hook = (path) => `http://127.0.0.1:${server.address().port}${path}`;

  beforeAll(async () => {
    const { createServer } = await import('node:http');
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        received.push({ path: req.url, body: JSON.parse(body || '{}') });
        res.writeHead(status);
        res.end();
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterAll(() => new Promise((resolve) => server.close(resolve)));

  const ADDED = [{
    id: 10, name: null, venue: 'Avicii Arena', festival: false, url: 'https://tickets.example/10', city: 'Stockholm', country: 'SE', concert_date: new Date('2027-03-12'), created_at: new Date(),
    bands: [{ band_rel: { id: 1, name: 'Ghost' } }],
  }];
  const wishlist = (extra = {}) => ({
    id: 7, user_id: 'user-1', discord_webhook: hook('/mine'), bands: [{ band_id: 1, tier: 'LOVE' }], ...extra,
  });

  beforeEach(async () => {
    received = [];
    status = 204;
    prisma.wishlist.findUnique.mockResolvedValue(wishlist());
    prisma.concert.findMany.mockResolvedValue(ADDED);
    const { sendLimit } = createRequire(import.meta.url)('./wishlists/recap.js');
    for (const ip of ['::ffff:127.0.0.1', '127.0.0.1', '::1']) await sendLimit.resetKey(ip);
  });

  it("counts the week's new shows by city, in the viewer's zone", async () => {
    const res = await request(app).get('/wishlists/7/weekly?tz=Europe/Stockholm&weeks_ago=1').set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      total: 1, time_zone: 'Europe/Stockholm', country_count: 1,
      cities: [{
        city: 'Stockholm', country: 'SE', count: 1,
        concerts: [{
          id: 10, concert_date: '2027-03-12T00:00:00.000Z', name: null, venue: 'Avicii Arena', festival: false,
          url: 'https://tickets.example/10',
          bands: [{ id: 1, name: 'Ghost', tier: 'LOVE' }],
        }],
      }],
    });
    expect(Date.parse(res.body.end) - Date.parse(res.body.start)).toBeGreaterThanOrEqual(167 * 3600 * 1000);
  });

  it('says whether there is a webhook, and never what it is', async () => {
    // A webhook url is enough to post as it, so it stays on the server.
    const res = await request(app).get('/wishlists/7/weekly').set(...authHeader({ id: 'user-1' }));

    expect(res.body.discord).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain('/mine');
  });

  it('refuses a zone it does not know, and a week out of range', async () => {
    for (const q of ['tz=Mars/Olympus_Mons', 'weeks_ago=-1', 'weeks_ago=9999', 'weeks_ago=one']) {
      const res = await request(app).get(`/wishlists/7/weekly?${q}`).set(...authHeader({ id: 'user-1' }));
      expect([q, res.status]).toEqual([q, 400]);
    }
    expect(prisma.concert.findMany).not.toHaveBeenCalled();
  });

  it('posts the week to the wishlist\'s own webhook', async () => {
    const res = await request(app).post('/wishlists/7/weekly/discord').set(...authHeader({ id: 'user-1' }))
      .send({ tz: 'Europe/Stockholm', weeks_ago: 0 });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ sent: true, total: 1 });
    expect(received).toHaveLength(1);
    expect(received[0].path).toBe('/mine');
    expect(received[0].body.embeds[0].title).toMatch(/^Week \d+: 1 new concert$/);
    expect(received[0].body.embeds[0].description).toContain('**Ghost**');
  });

  it('says so when there is no webhook to post to', async () => {
    prisma.wishlist.findUnique.mockResolvedValue(wishlist({ discord_webhook: null }));

    const res = await request(app).post('/wishlists/7/weekly/discord').set(...authHeader({ id: 'user-1' })).send({});

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/no Discord webhook/);
    expect(prisma.concert.findMany).not.toHaveBeenCalled();
  });

  it('does not post an empty week', async () => {
    prisma.concert.findMany.mockResolvedValue([]);

    const res = await request(app).post('/wishlists/7/weekly/discord').set(...authHeader({ id: 'user-1' })).send({});

    expect(res.status).toBe(409);
    expect(received).toHaveLength(0);
  });

  it('answers 502 when Discord turns the post down', async () => {
    status = 404;
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await request(app).post('/wishlists/7/weekly/discord').set(...authHeader({ id: 'user-1' })).send({});

    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/Discord did not take the post/);
  });
});

describe('GET /wishlists/:id/festivals', () => {
  const me = authHeader({ id: 'user-1', role: 'USER' });
  const act = (id, name) => ({ band_rel: { id, name } });
  const COPENHELL = {
    id: 300, name: 'Gojira @ Copenhell', venue: 'Copenhell', city: 'Copenhagen', country: 'DK',
    concert_date: new Date('2027-06-17T00:00:00Z'), url: null, metadata: null,
    bands: [act(1, 'Opeth'), act(2, 'Gojira')],
  };
  const where = () => prisma.concert.findMany.mock.calls[0][0].where;

  beforeEach(() => {
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1', bands: [{ band_id: 2, tier: 'LOVE' }] });
    prisma.notificationSubscription.findMany.mockResolvedValue([]);
    prisma.$queryRaw.mockResolvedValue([]);
    prisma.concert.findMany.mockResolvedValue([COPENHELL]);
  });

  it('lists each festival with your bands on it', async () => {
    const res = await request(app).get('/wishlists/7/festivals').set(...me);

    expect(res.status).toBe(200);
    expect(res.body.festivals).toEqual([expect.objectContaining({
      name: 'Copenhell', first: '2027-06-17', acts: 2, watched: false,
      bands: [{ id: 2, name: 'Gojira', tier: 'LOVE' }],
    })]);
  });

  it('asks for what is flagged a festival, listed as one by Songkick, or crowded enough to be one', async () => {
    prisma.$queryRaw.mockResolvedValue([{ id: 300 }]);

    await request(app).get('/wishlists/7/festivals').set(...me);

    const signals = where().AND[1].OR;
    expect(signals).toContainEqual({ festival: true });
    expect(signals).toContainEqual({ url: { contains: 'songkick.com/festivals/', mode: 'insensitive' } });
    expect(signals).toContainEqual({ id: { in: [300] } });
  });

  it('counts a festival you watch, before anything else would mark it one', async () => {
    // Copenhell's first act is one Bandsintown page: no flag, no Songkick
    // page, one act on the bill.
    prisma.notificationSubscription.findMany.mockResolvedValue([{ tour_query: 'copenhell', venue_query: null }]);

    const res = await request(app).get('/wishlists/7/festivals').set(...me);

    expect(where().AND[1].OR).toContainEqual({ AND: [{ OR: [
      { name: { contains: 'copenhell', mode: 'insensitive' } },
      { venue: { contains: 'copenhell', mode: 'insensitive' } },
    ] }] });
    expect(prisma.notificationSubscription.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { user_id: 'user-1', tour_query: { not: null } },
    }));
    expect(res.body.festivals[0].watched).toBe(true);
  });

  it('leaves out a tour Songkick files as a festival, unless something else says it is one', async () => {
    const date = (id, city, over = {}) => ({
      ...COPENHELL, id, city, name: 'Hollywood Undead: EU/UK 2027', venue: `Venue ${id}`, festival: false,
      url: `http://www.songkick.com/festivals/3808399-hollywood-undead-euuk/id/${id}-hollywood-undead-euuk-2027`,
      bands: [act(9, 'Hollywood Undead')], ...over,
    });
    prisma.concert.findMany.mockResolvedValue([date(1, 'Prague'), date(2, 'Warsaw'), date(3, 'Gothenburg', { festival: true }), COPENHELL]);

    const res = await request(app).get('/wishlists/7/festivals').set(...me);

    expect(res.body.festivals.map((f) => f.city)).toEqual(['Copenhagen', 'Gothenburg']);
  });

  it('leaves out what has already happened, by calendar day', async () => {
    await request(app).get('/wishlists/7/festivals').set(...me);

    const from = where().AND[0].OR.find((c) => c.concert_date?.gte).concert_date.gte;
    expect(from.toISOString()).toBe(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
  });
});

describe('DELETE /wishlists/:id', () => {
  beforeEach(() => {
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1' });
    prisma.wishlistBandReference.deleteMany.mockResolvedValue({ count: 2 });
    prisma.wishlist.delete.mockResolvedValue({ id: 7 });
  });

  it('deletes its band references and itself in one transaction', async () => {
    prisma.concertAttendance.count = vi.fn(async () => 0);

    const res = await request(app).delete('/wishlists/7').set(...authHeader({ id: 'user-1', role: 'ADMIN' }));

    expect(res.status).toBe(200);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.wishlistBandReference.deleteMany).toHaveBeenCalledWith({ where: { wishlist_id: 7 } });
  });

  it('refuses in words while shows attended still hang off it', async () => {
    prisma.concertAttendance.count = vi.fn(async () => 2);

    const res = await request(app).delete('/wishlists/7').set(...authHeader({ id: 'user-1', role: 'ADMIN' }));

    expect(res.status).toBe(409);
    expect(prisma.wishlist.delete).not.toHaveBeenCalled();
  });
});

describe('POST /wishlists/:id/calendar-token', () => {
  it('only writes a token where there is none, and answers with what is stored', async () => {
    // Two requests at once each minted a token and the second overwrote the
    // first, breaking whichever calendar had subscribed with it.
    prisma.wishlist.findUnique
      .mockResolvedValueOnce({ id: 7, user_id: 'user-1', calendar_token: null })
      .mockResolvedValueOnce({ calendar_token: 'the-one-that-won' });
    prisma.wishlist.updateMany.mockResolvedValue({ count: 0 });
    process.env.CALLBACK_URL = 'https://api.example.test';

    const res = await request(app).post('/wishlists/7/calendar-token').set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(200);
    expect(prisma.wishlist.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 7, calendar_token: null },
    }));
    expect(res.body.token).toBe('the-one-that-won');
  });
});

describe('wishlist answers carry no credentials (THO-966)', () => {
  // Every one of these answers used to be the raw row, so the Discord webhook
  // (a URL anyone can post to as the bot) and the calendar token (which reads
  // the feed without signing in) went to concert-map on each load, though it
  // reads neither. The token is handed out only by the calendar-token routes.
  const WEBHOOK_THO966 = 'https://discord.com/api/webhooks/1/secret-tho966';
  const CAL_TOKEN_THO966 = 'cal-tho966';
  const wishlistRowTho966 = (over = {}) => ({
    id: 7, name: 'My Wishlist', user_id: 'user-1',
    discord_webhook: WEBHOOK_THO966, calendar_token: CAL_TOKEN_THO966,
    last_active_at: null, calendar_token_at: null, bands: [],
    ...over,
  });
  const expectNoCredentialsTho966 = (body) => {
    expect(body).not.toHaveProperty('discord_webhook');
    expect(body).not.toHaveProperty('calendar_token');
    expect(JSON.stringify(body)).not.toContain('secret-tho966');
    expect(JSON.stringify(body)).not.toContain(CAL_TOKEN_THO966);
  };

  // POST and PUT spend the shared write limiter; see the sweep near the top.
  // Reset before as well as after: the describes above this one spend it
  // without handing it back, and these four writes came back 429.
  const resetWriteLimitTho966 = async () => {
    const { rateLimit } = createRequire(import.meta.url)('./wishlists/shared.js');
    for (const ip of ['::ffff:127.0.0.1', '127.0.0.1', '::1']) await rateLimit.resetKey(ip);
  };
  beforeAll(resetWriteLimitTho966);
  afterAll(resetWriteLimitTho966);

  it('GET /wishlists says whether a webhook is set without sending it', async () => {
    prisma.wishlist.findMany.mockResolvedValue([wishlistRowTho966()]);
    const res = await request(app).get('/wishlists').set(...authHeader({ id: 'user-1' }));
    expect(res.status).toBe(200);
    expectNoCredentialsTho966(res.body[0]);
    expect(res.body[0]).toMatchObject({ id: 7, name: 'My Wishlist', user_id: 'user-1', has_discord_webhook: true, bands: [] });
    expect(res.body[0]).toHaveProperty('last_active_at');
    expect(res.body[0]).toHaveProperty('calendar_token_at');
  });

  it('GET /wishlists reports no webhook as false', async () => {
    prisma.wishlist.findMany.mockResolvedValue([wishlistRowTho966({ discord_webhook: null })]);
    const res = await request(app).get('/wishlists').set(...authHeader({ id: 'user-1' }));
    expect(res.body[0].has_discord_webhook).toBe(false);
  });

  it('GET /wishlists/:id does not hand an admin another user\'s webhook or id', async () => {
    // An admin may read anyone's map (allowAdmin), which made this the one
    // route that sent a webhook to someone who is not its owner.
    prisma.wishlist.findUnique.mockResolvedValue(wishlistRowTho966({ user_id: 'user-2' }));
    prisma.band.findMany.mockResolvedValue([]);
    prisma.concertAttendance.findMany.mockResolvedValue([]);
    const res = await request(app).get('/wishlists/7').set(...authHeader({ id: 'user-1', role: 'ADMIN' }));
    expect(res.status).toBe(200);
    expectNoCredentialsTho966(res.body);
    expect(res.body).not.toHaveProperty('user_id');
    expect(res.body).toMatchObject({ id: 7, name: 'My Wishlist', bands: [] });
    expect(res.body).toHaveProperty('concerts');
  });

  const createTho966 = () => request(app).post('/wishlists').set(...authHeader({ id: 'user-1' }))
    .send({ name: 'My Wishlist', discord_webhook: WEBHOOK_THO966 });

  it('POST /wishlists does not echo the webhook of a new wishlist', async () => {
    prisma.wishlist.findUnique.mockResolvedValue(null);
    prisma.wishlist.create.mockResolvedValue(wishlistRowTho966());
    const res = await createTho966();
    expect(res.status).toBe(201);
    expectNoCredentialsTho966(res.body);
    expect(res.body).toMatchObject({ id: 7, has_discord_webhook: true });
  });

  it('POST /wishlists does not send the webhook of the wishlist you already have', async () => {
    prisma.wishlist.findUnique.mockResolvedValue(wishlistRowTho966());
    const res = await createTho966();
    expect(res.status).toBe(200);
    expectNoCredentialsTho966(res.body);
    expect(res.body).toMatchObject({ id: 7, has_discord_webhook: true });
  });

  it('POST /wishlists does not send the winner\'s webhook to the loser of a race', async () => {
    prisma.wishlist.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(wishlistRowTho966());
    prisma.wishlist.create.mockRejectedValue(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }));
    const res = await createTho966();
    expect(res.status).toBe(200);
    expectNoCredentialsTho966(res.body);
    expect(res.body).toMatchObject({ id: 7, has_discord_webhook: true });
  });

  it('PUT /wishlists/:id does not echo the webhook it just stored', async () => {
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1' });
    prisma.wishlist.update.mockResolvedValue(wishlistRowTho966());
    const res = await request(app).put('/wishlists/7').set(...authHeader({ id: 'user-1', role: 'ADMIN' }))
      .send({ name: 'My Wishlist', discord_webhook: WEBHOOK_THO966 });
    expect(res.status).toBe(200);
    expectNoCredentialsTho966(res.body);
    expect(res.body).toMatchObject({ id: 7, name: 'My Wishlist', user_id: 'user-1', has_discord_webhook: true, bands: [] });
  });

  it('still hands the owner the calendar token from its own route', async () => {
    // The one place the token is meant to reach the client; pinned so the
    // whitelist above is not copied onto it.
    prisma.wishlist.findUnique.mockResolvedValue({ id: 7, user_id: 'user-1', calendar_token: CAL_TOKEN_THO966, calendar_token_at: null });
    process.env.CALLBACK_URL = 'https://api.example.test';
    const res = await request(app).get('/wishlists/7/calendar-token').set(...authHeader({ id: 'user-1' }));
    expect(res.status).toBe(200);
    expect(res.body.token).toBe(CAL_TOKEN_THO966);
  });
});
