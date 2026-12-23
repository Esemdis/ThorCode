import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import { inspect } from 'node:util';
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
