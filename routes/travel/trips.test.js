import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import { inspect } from 'node:util';
import { Prisma } from '@prisma/client';
import { buildApp, authHeader, installFakePrisma } from '../../test/routeApp.js';

// Seeded before the router is imported — see installFakePrisma.
const prisma = installFakePrisma({
  trip: {
    create: vi.fn(async ({ data }) => ({ id: 9, ...data })),
    update: vi.fn(async ({ data }) => ({ id: 5, ...data })),
    findFirst: vi.fn(),
  },
  tripItem: {},
});

const { default: router } = await import('./trips.js');
const app = buildApp(router);

describe('a trip weather sync the Python service turns away', () => {
  // trips.js reported this through `fail`, which answers 500 and, outside
  // production, hands back the caught message — so an upstream 401 arrived as
  // this API's own 500 saying "Request failed with status code 401".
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
    process.env.SCRAPER_TOKEN = 'tho982-scraper-secret';
  });

  afterAll(() => new Promise((resolve) => server.close(resolve)));

  it('answers a bad gateway naming the shared secret', async () => {
    const res = await request(app).post('/sync-weather').set(...authHeader({ role: 'ADMIN' }));

    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/SCRAPER_TOKEN/);
    expect(res.body.error).not.toMatch(/Request failed with status/);
  });

  it('logs the upstream status, never the scraper token it sent', async () => {
    // The whole axios error was logged, and its config carries the request's
    // `Authorization: Bearer <SCRAPER_TOKEN>` header straight into docker logs.
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await request(app).post('/sync-weather').set(...authHeader({ role: 'ADMIN' }));

    const logged = spy.mock.calls
      .map((args) => args.map((a) => (typeof a === 'string' ? a : inspect(a))).join(' '))
      .join('\n');
    expect(logged).toMatch(/sync-weather/);
    expect(logged).toMatch(/401/);
    expect(logged).not.toContain('tho982-scraper-secret');
  });
});

describe('POST /travel/trips', () => {
  it('answers a malformed body with 400 rather than letting Prisma throw', async () => {
    // A string in tags, or a date that does not parse, reached Prisma and came
    // back as a 500 with nothing to say which field.
    for (const body of [{ name: 'Lisbon', tags: 'city' }, { name: 'Lisbon', start_date: 'soon' }]) {
      const res = await request(app).post('/').set(...authHeader()).send(body);
      expect(res.status).toBe(400);
    }
    expect(prisma.trip.create).not.toHaveBeenCalled();
  });

  it('creates the trip for the caller', async () => {
    const res = await request(app).post('/').set(...authHeader({ id: 'user-1' })).send({ name: 'Lisbon' });

    expect(res.status).toBe(201);
    expect(prisma.trip.create).toHaveBeenCalledWith({
      data: { name: 'Lisbon', tags: [], user_id: 'user-1' },
    });
  });
});

describe('POST /travel/trips/:id/duplicate', () => {
  it('copies the trip and its items in one write, bags included', async () => {
    prisma.trip.findFirst.mockResolvedValue({
      id: 5, name: 'Lisbon', destination: 'Lisbon', notes: null, tags: ['city'],
      items: [{ name: 'Tent', category: 'Shelter', status: 'PACKED', note: null, url: null, sort_order: 0, gear_item_id: 3, bag_id: 4, worn: false, per_day: 2 }],
    });

    const res = await request(app).post('/5/duplicate').set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(201);
    expect(prisma.trip.create).toHaveBeenCalledTimes(1);
    const { data } = prisma.trip.create.mock.calls[0][0];
    expect(data.name).toBe('Copy of Lisbon');
    expect(data.items.create).toEqual([expect.objectContaining({ gear_item_id: 3, bag_id: 4, per_day: 2 })]);
  });
});

// Seeds the fakes afresh in each test: properties assigned to the shared fake
// prisma carry over between tests, and another suite here assigns its own
// $transaction. The fake trip.delete removes that trip's reviews, as the
// database cascade does. It has no rollback, so these tests cannot prove one.
function seedTripDeleteTho1316({ gear, reviews, tripOwner = 'user-1' }) {
  const gearRows = new Map(gear.map((g) => [g.id, { essential: false, review_status: null, review_streak: 0, review_count: 0, last_review_at: null, ...g }]));
  let reviewRows = reviews.map((r, i) => ({
    id: i + 1, verdict: 'KEEP', rating: null, created_at: new Date('2026-01-01'),
    trip_rel: { start_date: new Date('2026-01-01') }, ...r,
  }));
  prisma.gearItem = {
    findUnique: vi.fn(async ({ where }) => (gearRows.has(where.id) ? { ...gearRows.get(where.id) } : null)),
    update: vi.fn(async ({ where, data }) => Object.assign(gearRows.get(where.id), data)),
  };
  prisma.itemReview = {
    findMany: vi.fn(async ({ where, distinct }) => {
      if (where.trip_id !== undefined) {
        const onTrip = reviewRows.filter((r) => r.trip_id === where.trip_id && r.gear_item_id != null);
        if (!distinct) return onTrip;
        const seen = new Set();
        return onTrip.filter((r) => !seen.has(r.gear_item_id) && seen.add(r.gear_item_id))
          .map((r) => ({ gear_item_id: r.gear_item_id }))
          .sort((a, b) => a.gear_item_id - b.gear_item_id);
      }
      return reviewRows.filter((r) => r.gear_item_id === where.gear_item_id);
    }),
  };
  prisma.trip.delete = vi.fn(async ({ where }) => {
    if (where.user_id !== tripOwner) throw Object.assign(new Error('not found'), { code: 'P2025' });
    reviewRows = reviewRows.filter((r) => r.trip_id !== where.id);
    return { id: where.id };
  });
  prisma.$transaction = vi.fn((cb) => cb(prisma));
  return gearRows;
}

describe('DELETE /travel/trips/:id recomputes the gear it reviewed (THO-1316)', () => {
  it('clears a flag whose only review went with the deleted trip', async () => {
    const gearRows = seedTripDeleteTho1316({
      gear: [{ id: 7, review_status: 'FLAGGED', review_count: 1, last_review_at: new Date('2026-01-01') }],
      reviews: [{ trip_id: 5, gear_item_id: 7, verdict: 'DITCH' }],
    });

    const res = await request(app).delete('/5').set(...authHeader());

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ message: 'Trip deleted' });
    expect(gearRows.get(7)).toMatchObject({ review_status: null, review_count: 0, last_review_at: null });
  });

  it('unlocks gear left with two good reviews once the third goes with the trip', async () => {
    const gearRows = seedTripDeleteTho1316({
      gear: [{ id: 7, review_status: 'LOCKED', review_streak: 3, review_count: 3 }],
      reviews: [
        { trip_id: 1, gear_item_id: 7, trip_rel: { start_date: new Date('2026-01-01') } },
        { trip_id: 2, gear_item_id: 7, trip_rel: { start_date: new Date('2026-02-01') } },
        { trip_id: 5, gear_item_id: 7, trip_rel: { start_date: new Date('2026-03-01') } },
      ],
    });

    const res = await request(app).delete('/5').set(...authHeader());

    expect(res.status).toBe(200);
    expect(gearRows.get(7)).toMatchObject({ review_status: null, review_streak: 2, review_count: 2 });
  });

  it('recomputes each gear item once, and skips reviews of items not in the catalog', async () => {
    seedTripDeleteTho1316({
      gear: [{ id: 7 }, { id: 8 }],
      reviews: [
        { trip_id: 5, gear_item_id: 7 },
        { trip_id: 5, gear_item_id: 7 },
        { trip_id: 5, gear_item_id: 8 },
        { trip_id: 5, gear_item_id: null },
      ],
    });

    const res = await request(app).delete('/5').set(...authHeader());

    expect(res.status).toBe(200);
    expect(prisma.gearItem.update.mock.calls.map(([arg]) => arg.where.id)).toEqual([7, 8]);
  });

  it('keeps essential gear locked', async () => {
    const gearRows = seedTripDeleteTho1316({
      gear: [{ id: 7, essential: true, review_status: 'LOCKED', review_count: 1 }],
      reviews: [{ trip_id: 5, gear_item_id: 7, verdict: 'DITCH' }],
    });

    await request(app).delete('/5').set(...authHeader());

    expect(gearRows.get(7)).toMatchObject({ review_status: 'LOCKED', review_count: 0 });
  });

  it("answers 404 for someone else's trip and touches no gear", async () => {
    seedTripDeleteTho1316({
      gear: [{ id: 7, review_status: 'FLAGGED', review_count: 1 }],
      reviews: [{ trip_id: 5, gear_item_id: 7, verdict: 'DITCH' }],
      tripOwner: 'someone-else',
    });

    const res = await request(app).delete('/5').set(...authHeader());

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Trip not found');
    expect(prisma.gearItem.update).not.toHaveBeenCalled();
  });

  it('answers an error when a recompute fails, from inside the transaction', async () => {
    seedTripDeleteTho1316({
      gear: [{ id: 7 }],
      reviews: [{ trip_id: 5, gear_item_id: 7 }],
    });
    prisma.gearItem.update.mockRejectedValue(new Error('connection lost'));
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await request(app).delete('/5').set(...authHeader());

    expect(res.status).toBe(500);
    // The fake has no rollback; this shows the failure leaves the callback, which is what rolls the real one back.
    await expect(prisma.$transaction.mock.results[0].value).rejects.toThrow('connection lost');
    quiet.mockRestore();
  });
});

describe('GET /travel/trips/:id bag photo (THO-656, THO-1086)', () => {
  // A bag photo is up to 300 kB of base64. Selected through bag_rel it went out
  // once per item in the bag, 40 copies for a bag of 40 items.
  const tho1086Photo = 'data:image/png;base64,' + 'A'.repeat(1000);
  const tho1086Items = [
    { id: 1, bag_id: 200, bag_rel: { id: 200, name: 'Toiletry bag', brand: null } },
    { id: 2, bag_id: 200, bag_rel: { id: 200, name: 'Toiletry bag', brand: null } },
    { id: 3, bag_id: 300, bag_rel: { id: 300, name: 'Backpack', brand: 'Osprey' } },
    { id: 4, bag_id: null, bag_rel: null },
  ];

  it("does not select the bag photo on each item", async () => {
    prisma.trip.findFirst.mockResolvedValue({ id: 5, items: [] });

    const res = await request(app).get('/5').set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(200);
    const { include } = prisma.trip.findFirst.mock.calls[0][0];
    expect(include.items.include.bag_rel).toEqual({ select: { id: true, name: true, brand: true } });
  });

  it("sends each bag's photo once, in a bags map keyed by the bag's id, so a bag card still shows it when the bag is not on the trip", async () => {
    prisma.trip.findFirst.mockResolvedValue({ id: 5, items: tho1086Items });
    prisma.gearItem = { findMany: vi.fn(async () => [
      { id: 200, name: 'Toiletry bag', brand: null, photo: tho1086Photo },
      { id: 300, name: 'Backpack', brand: 'Osprey', photo: null },
    ]) };

    const res = await request(app).get('/5').set(...authHeader({ id: 'user-1' }));

    expect(res.status).toBe(200);
    expect(res.body.data.bags).toEqual({
      200: { id: 200, name: 'Toiletry bag', brand: null, photo: tho1086Photo },
      300: { id: 300, name: 'Backpack', brand: 'Osprey', photo: null },
    });
    expect(JSON.stringify(res.body.data.items)).not.toContain(tho1086Photo);
    expect(res.body.data.items.map((i) => i.id)).toEqual([1, 2, 3, 4]);
  });

  it("asks for each bag once, and only the caller's", async () => {
    prisma.trip.findFirst.mockResolvedValue({ id: 5, items: tho1086Items });
    prisma.gearItem = { findMany: vi.fn(async () => []) };

    await request(app).get('/5').set(...authHeader({ id: 'user-1' }));

    expect(prisma.gearItem.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.gearItem.findMany.mock.calls[0][0].where).toEqual({ id: { in: [200, 300] }, user_id: 'user-1' });
  });

  it('asks for no bags, and sends an empty map, when no item is in a bag', async () => {
    prisma.trip.findFirst.mockResolvedValue({ id: 5, items: [{ id: 4, bag_id: null, bag_rel: null }] });
    prisma.gearItem = { findMany: vi.fn(async () => []) };

    const res = await request(app).get('/5').set(...authHeader({ id: 'user-1' }));

    expect(prisma.gearItem.findMany).not.toHaveBeenCalled();
    expect(res.body.data.bags).toEqual({});
  });
});

describe('GET /travel/trips/weather-pending across daily runs (THO-1315)', () => {
  // python-crohn asks once a day and stores the forecasts a little after it
  // asked. With a 24 hour limit the row was a few seconds too young at the next
  // run and was skipped, so a trip got a new forecast every second day.
  const sysTho1315 = () => authHeader({ id: 'sys', role: 'SYSTEM' });

  // One trip whose findMany answers only if the route's own staleness
  // threshold is later than its stamp, as the database would.
  function seedTripTho1315(stamp) {
    const row = { id: 1, weather_updated_at: stamp };
    prisma.trip.findMany = vi.fn(async ({ where }) => {
      const threshold = where.OR[1].OR[1].weather_updated_at.lt;
      return row.weather_updated_at < threshold ? [{ id: 1 }] : [];
    });
    prisma.trip.updateMany = vi.fn(async ({ data }) => {
      row.weather_updated_at = data.weather_updated_at;
      return { count: 1 };
    });
    prisma.$transaction = (ops) => Promise.all(ops);
    return row;
  }

  // Not all timers: faking them all can hang supertest.
  afterEach(() => { vi.useRealTimers(); });

  it('has a running trip due at every daily run, though the last one stored it a little after it asked', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    seedTripTho1315(new Date('2027-01-01T03:00:20Z'));
    const due = [];
    for (let day = 2; day <= 7; day++) {
      vi.setSystemTime(new Date(`2027-01-0${day}T03:00:00Z`));
      const { body } = await request(app).get('/weather-pending').set(...sysTho1315());
      if (body.length) {
        vi.setSystemTime(new Date(`2027-01-0${day}T03:00:20Z`));
        await request(app).patch('/weather/bulk').set(...sysTho1315()).send([{ id: 1, weather_data: { days: [] } }]);
      }
      due.push(body.length === 1);
    }
    expect(due).toEqual([true, true, true, true, true, true]);
  });

  it('leaves a trip fetched earlier the same day alone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-02T03:00:00Z'));
    seedTripTho1315(new Date('2027-01-01T15:00:00Z'));
    const { body } = await request(app).get('/weather-pending').set(...sysTho1315());
    expect(body).toEqual([]);
  });
});

describe('PATCH /travel/trips/:id and the stored forecast (THO-1320)', () => {
  const day = (s) => new Date(`${s}T00:00:00.000Z`);
  const lisbon = { destination: 'Lisbon', start_date: day('2027-03-01'), end_date: day('2027-03-05') };
  // What travel-bag's form sends on every save, changed or not.
  const form = { name: 'Trip', destination: 'Lisbon', start_date: '2027-03-01', end_date: '2027-03-05', tags: [] };

  async function saved(body) {
    prisma.trip.findFirst.mockResolvedValue(lisbon);
    prisma.trip.update.mockImplementation(async ({ data }) => ({ id: 5, ...data }));
    const res = await request(app).patch('/5').set(...authHeader()).send(body);
    expect(res.status).toBe(200);
    return prisma.trip.update.mock.calls[0][0].data;
  }

  it.each([
    ['destination', { ...form, destination: 'Porto' }],
    ['dates', { ...form, end_date: '2027-03-06' }],
    ['last day alone', { end_date: '2027-03-06' }],
  ])('drops the forecast when the %s changed', async (_what, body) => {
    const data = await saved(body);

    expect(data.weather_data).toBe(Prisma.DbNull);
    expect(data.weather_updated_at).toBeNull();
  });

  it.each([
    ['the form is saved with only a new name', { ...form, name: 'Spring in Lisbon' }],
    ['only the notes are sent', { notes: 'Bring a hat' }],
  ])('keeps it when %s', async (_what, body) => {
    const data = await saved(body);

    expect(data).not.toHaveProperty('weather_data');
    expect(data).not.toHaveProperty('weather_updated_at');
  });

  it("answers 404 for somebody else's trip and writes nothing", async () => {
    prisma.trip.findFirst.mockResolvedValue(null);

    const res = await request(app).patch('/5').set(...authHeader({ id: 'other' })).send({ destination: 'Porto' });

    expect(res.status).toBe(404);
    expect(prisma.trip.findFirst.mock.calls[0][0].where).toEqual({ id: 5, user_id: 'other' });
    expect(prisma.trip.update).not.toHaveBeenCalled();
  });
});

describe('a trip edited while its forecast is being fetched (THO-1324)', () => {
  const sysTho1324 = () => authHeader({ id: 'sys', role: 'SYSTEM' });
  const day = (s) => new Date(`${s}T00:00:00.000Z`);
  const oldForecast = { location: 'Lisbon, Portugal', days: [{ date: '2025-03-01' }] };

  // One finished trip behind both routes and the edit, matching updateMany's where on
  // every key it is given, as the database would.
  function storedTripTho1324() {
    const row = {
      id: 5, destination: 'Lisbon', start_date: day('2025-03-01'), end_date: day('2025-03-05'),
      weather_data: null, weather_updated_at: null,
    };
    const value = (v) => (v instanceof Date ? v.getTime() : v);
    prisma.trip.findMany = vi.fn(async ({ select }) => (
      row.weather_data ? [] : [Object.fromEntries(Object.keys(select).map((k) => [k, row[k]]))]
    ));
    prisma.trip.findFirst.mockImplementation(async () => ({ ...row }));
    prisma.trip.update.mockImplementation(async ({ data }) => {
      Object.assign(row, data);
      if (row.weather_data === Prisma.DbNull) row.weather_data = null;
      return { ...row };
    });
    prisma.trip.updateMany = vi.fn(async ({ where, data }) => {
      if (!Object.entries(where).every(([k, v]) => value(row[k]) === value(v))) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    });
    prisma.$transaction = (ops) => Promise.all(ops);
    return row;
  }

  const pending = async () => (await request(app).get('/weather-pending').set(...sysTho1324())).body;
  const store = (body) => request(app).patch('/weather/bulk').set(...sysTho1324()).send(body);

  it.each([
    ['place', { destination: 'Porto' }],
    ['first day', { start_date: '2025-03-02' }],
    ['last day', { end_date: '2025-03-06' }],
  ])('does not get the forecast for its old %s, and stays due', async (_what, edit) => {
    const row = storedTripTho1324();
    const [asked] = await pending();
    expect((await request(app).patch('/5').set(...authHeader()).send(edit)).status).toBe(200);

    const res = await store([{ ...asked, weather_data: oldForecast }]);

    expect(res.body).toEqual({ ok: true, updated: 0, skipped: 1 });
    expect(row.weather_data).toBeNull();
    expect(await pending()).toHaveLength(1);
  });

  it('gets it when only its name changed', async () => {
    const row = storedTripTho1324();
    const [asked] = await pending();
    await request(app).patch('/5').set(...authHeader()).send({ name: 'Spring' });

    const res = await store([{ ...asked, weather_data: oldForecast }]);

    expect(res.body).toEqual({ ok: true, updated: 1, skipped: 0 });
    expect(row.weather_data).toEqual(oldForecast);
  });

  it('still stores a forecast from a sync that does not say what it was for', async () => {
    const row = storedTripTho1324();

    const res = await store([{ id: 5, weather_data: oldForecast }]);

    expect(res.body).toEqual({ ok: true, updated: 1, skipped: 0 });
    expect(row.weather_data).toEqual(oldForecast);
  });

  it('matches every entry on its own place and days past the first chunk', async () => {
    prisma.trip.updateMany = vi.fn(async () => ({ count: 1 }));
    prisma.$transaction = (ops) => Promise.all(ops);
    const entries = Array.from({ length: 30 }, (_, i) => ({
      id: i + 1, destination: `City ${i + 1}`, start_date: '2025-03-01', end_date: '2025-03-05', weather_data: oldForecast,
    }));

    await store(entries);

    const wheres = prisma.trip.updateMany.mock.calls.map(([{ where }]) => where);
    expect(wheres.map((w) => [w.id, w.destination])).toEqual(entries.map((e) => [e.id, e.destination]));
  });

  it('stores nothing when one entry says only half of it', async () => {
    prisma.trip.updateMany = vi.fn(async () => ({ count: 1 }));

    const res = await store([{ id: 4, weather_data: oldForecast }, { id: 5, destination: 'Lisbon', weather_data: oldForecast }]);

    expect(res.status).toBe(400);
    expect(prisma.trip.updateMany).not.toHaveBeenCalled();
  });
});
