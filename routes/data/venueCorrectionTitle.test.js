import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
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
const app = buildApp(router);
beforeEach(() => vi.clearAllMocks());

const northlaneAtFallan = {
  id: 55, event_id: 'bit_1', name: 'Northlane @ Fållan', venue: 'Fållan', city: 'Stockholm', country: 'SE', city_id: 4, venue_id: 9,
  concert_date: new Date('2031-04-01T19:00:00Z'), latitude: '59.29', longitude: '18.08', source: 'bandsintown', sources: ['bandsintown'],
  festival: false, metadata: null, url: null, on_sale: false, sold_out: false, ticket_sale_start: null, price_min: null, price_max: null,
  price_currency: null, notify_pending: false, weather: { temp: 4 }, bands: [{ band: 1, band_rel: { name: 'Northlane' } }], _count: { bands: 1 },
};
const opethAtFallan = {
  event_id: 'bit_2', name: 'Opeth @ Fållan', venue: 'Fållan', city: 'Stockholm', country: 'SE', concert_date: '2031-04-04T19:00:00Z',
  latitude: '59.29', longitude: '18.08', source: 'bandsintown', bands: [{ band_id: 2 }],
};
const bulkVenueCorrection = (c) => request(app).post('/bulk').set(...authHeader({ id: 's', role: 'SYSTEM' })).send({ concerts: [c] });
const editVenueCorrection = async (stored, body) => {
  prisma.concert.findUnique.mockResolvedValue(stored);
  await request(app).patch('/concerts/55').set(...authHeader({ role: 'ADMIN' })).send(body).expect(200);
  const { data } = prisma.concert.update.mock.calls.at(-1)[0];
  prisma.concert.findUnique.mockResolvedValue(null);
  return data;
};

describe('venue corrected by an admin', () => {
  it('control: before the edit, Opeth three days later is stored', async () => {
    prisma.concert.findMany.mockResolvedValue([northlaneAtFallan]);
    expect((await bulkVenueCorrection(opethAtFallan)).body).toMatchObject({ inserted: 1, duplicates: 0 });
  });

  it('does not make the next band at the old venue vanish', async () => {
    const data = await editVenueCorrection(northlaneAtFallan, { venue: 'Slaktkyrkan' });
    prisma.concert.findMany.mockResolvedValue([{ ...northlaneAtFallan, ...data }]);
    expect((await bulkVenueCorrection(opethAtFallan)).body).toMatchObject({ inserted: 1, duplicates: 0 });
  });

  it('leaves a real event name alone when the venue changes', async () => {
    const data = await editVenueCorrection({ ...northlaneAtFallan, name: 'Northlane Spring Tour' }, { venue: 'Slaktkyrkan' });
    expect(data.name).toBeUndefined();
  });

  it('rewrites the fallback title with the new venue in the same update', async () => {
    const data = await editVenueCorrection(northlaneAtFallan, { venue: 'Slaktkyrkan' });
    expect(data.name).toBe('Northlane @ Slaktkyrkan');
  });

  it('leaves the name alone when only the date changes', async () => {
    const data = await editVenueCorrection(northlaneAtFallan, { concert_date: '2031-04-02' });
    expect(data.name).toBeUndefined();
  });
});
