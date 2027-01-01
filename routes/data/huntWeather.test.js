import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { createRequire } from 'node:module';
import { buildApp, authHeader, installFakePrisma } from '../../test/routeApp.js';

const prisma = installFakePrisma({
  band: { findMany: vi.fn(async () => [{ id: 1, name: 'Northlane' }, { id: 2, name: 'Opeth' }]) },
  concert: {
    findMany: vi.fn(async () => []), findUnique: vi.fn(async () => null),
    create: vi.fn(async ({ data }) => ({ id: 100, ...data })), update: vi.fn(async ({ data }) => data), updateMany: vi.fn(),
  },
  city: { upsert: vi.fn(async () => ({ id: 9, latitude: 1, longitude: 1 })), update: vi.fn(), findMany: vi.fn(async () => []) },
  concertBandReference: { findMany: vi.fn(async () => []), createMany: vi.fn() },
  $queryRaw: vi.fn(async () => [{ id: 33 }]),
  $executeRaw: vi.fn(async () => 0),
  $transaction: vi.fn(async (arg) => (typeof arg === 'function' ? arg(prisma) : Promise.all(arg))),
});
const { default: router } = await import('./bands.js');
const { Prisma } = createRequire(import.meta.url)('@prisma/client');
const app = buildApp(router);
beforeEach(() => vi.clearAllMocks());

const northlane = {
  id: 55, event_id: 'bit_1', name: 'Northlane @ Fållan', venue: 'Fållan', city: 'Stockholm', country: 'SE', city_id: 4, venue_id: 9,
  concert_date: new Date('2031-04-01T19:00:00Z'), latitude: '59.29', longitude: '18.08', source: 'bandsintown', sources: ['bandsintown'],
  festival: false, metadata: null, url: null, on_sale: false, sold_out: false, ticket_sale_start: null, price_min: null, price_max: null,
  price_currency: null, notify_pending: false, weather: { temp: 4 }, bands: [{ band: 1, band_rel: { name: 'Northlane' } }], _count: { bands: 1 },
};

const syncListing = (over) => ({
  event_id: 'bit_1', name: 'Northlane @ Fållan', venue: 'Fållan', city: 'Stockholm', country: 'SE',
  concert_date: '2031-04-01T19:00:00Z', latitude: '59.29', longitude: '18.08', source: 'bandsintown', bands: [{ band_id: 1 }], ...over,
});
const sync = (listing) => request(app).post('/bulk').set(...authHeader({ id: 's', role: 'SYSTEM' })).send({ concerts: [listing] });
const patch = (body) => request(app).patch('/concerts/55').set(...authHeader({ role: 'ADMIN' })).send(body);
const lastUpdate = () => prisma.concert.update.mock.calls.at(-1)?.[0].data;

describe('weather of a show that moved', () => {
  beforeEach(() => {
    prisma.concert.findUnique.mockResolvedValue(northlane);
    prisma.venue = { update: vi.fn() };
  });

  it('is dropped when an admin moves the date', async () => {
    await patch({ concert_date: '2031-07-01' }).expect(200);
    expect(lastUpdate()).toHaveProperty('weather', Prisma.DbNull);
  });
  it('is dropped when the sync moves it to another date and city', async () => {
    await sync(syncListing({
      name: 'Northlane @ Razzmatazz', venue: 'Razzmatazz', city: 'Barcelona', country: 'ES',
      concert_date: '2031-07-04T19:00:00Z', latitude: '41.39', longitude: '2.19',
    }));
    expect(lastUpdate()).toMatchObject({ venue: 'Razzmatazz', city: 'Barcelona' });
    expect(lastUpdate()).toHaveProperty('weather', Prisma.DbNull);
  });
  it('is dropped when the sync moves it to another day in the same place', async () => {
    await sync(syncListing({ concert_date: '2031-04-02T19:00:00Z' }));
    expect(lastUpdate()).toHaveProperty('weather', Prisma.DbNull);
  });
  it('is kept when the sync only fills in a start time on the same day', async () => {
    // A Bandsintown date at midnight that later gains its hour is the same show on the same day.
    prisma.concert.findUnique.mockResolvedValue({ ...northlane, concert_date: new Date('2031-04-01T00:00:00Z') });
    await sync(syncListing({ concert_date: '2031-04-01T19:30:00Z' }));
    expect(lastUpdate() ?? {}).not.toHaveProperty('weather');
  });
  it('is kept when the sync repeats what is stored', async () => {
    await sync(syncListing({}));
    expect(lastUpdate() ?? {}).not.toHaveProperty('weather');
  });
  it('is kept when an admin sends the date and position it already has', async () => {
    await patch({ concert_date: '2031-04-01', latitude: 59.29, longitude: 18.08 }).expect(200);
    expect(lastUpdate()).not.toHaveProperty('weather');
  });
  it('is kept when an admin only renames the venue', async () => {
    await patch({ venue: 'Fållan Stora' }).expect(200);
    expect(lastUpdate()).not.toHaveProperty('weather');
  });
  it('is dropped when an admin moves the position, for the other shows at the venue too', async () => {
    prisma.concert.findMany.mockResolvedValue([
      { id: 56, latitude: '59.29', longitude: '18.08' },
      { id: 57, latitude: '41.39', longitude: '2.19' },
    ]);
    await patch({ latitude: 41.39, longitude: 2.19 }).expect(200);
    expect(lastUpdate()).toHaveProperty('weather', Prisma.DbNull);
    // Only the sibling that actually changes position loses its weather; 57 already sits there.
    const clears = prisma.concert.updateMany.mock.calls.map(([a]) => a).filter((a) => 'weather' in a.data);
    expect(clears).toHaveLength(1);
    expect(clears[0].where).toEqual({ id: { in: [56] } });
    expect(clears[0].data.weather).toBe(Prisma.DbNull);
  });
});
