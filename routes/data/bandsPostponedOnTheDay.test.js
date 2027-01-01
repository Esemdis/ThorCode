import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { buildApp, authHeader, installFakePrisma } from '../../test/routeApp.js';

const prisma = installFakePrisma({
  band: { findMany: vi.fn(async () => [{ id: 1, name: 'Northlane' }]) },
  concert: { findMany: vi.fn(async () => []), findUnique: vi.fn(), update: vi.fn(async ({ data }) => data) },
  city: { upsert: vi.fn(async () => ({ id: 4, name: 'Stockholm' })), update: vi.fn(), findMany: vi.fn(async () => []) },
  concertBandReference: { findMany: vi.fn(async () => [{ band: 1 }]), createMany: vi.fn() },
  $queryRaw: vi.fn(async () => [{ id: 33 }]), $executeRaw: vi.fn(async () => 0),
  $transaction: vi.fn(async (run) => run(prisma)),
});
const { default: router } = await import('./bands.js');
const app = buildApp(router);

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2031-04-01T08:00:00Z') });
});
afterEach(() => vi.useRealTimers());

const postponedStored = (was, over = {}) => ({
  id: 55, event_id: 'sk_1', name: 'Northlane', venue: 'Fållan', city: 'Stockholm', country: 'SE', city_id: 4,
  concert_date: new Date(was), latitude: '59.29', longitude: '18.08', source: 'songkick', sources: ['songkick'],
  on_sale: false, sold_out: false, _count: { bands: 1 }, ...over,
});
const postponedListing = (over = {}) => ({
  event_id: 'sk_1', name: 'Northlane', venue: 'Fållan', city: 'Stockholm', country: 'SE',
  concert_date: '2031-06-10T00:00:00Z', latitude: '59.29', longitude: '18.08', source: 'songkick',
  bands: [{ band_id: 1 }], ...over,
});
const sendPostponed = (listing) => request(app).post('/bulk').set(...authHeader({ id: 's', role: 'SYSTEM' }))
  .send({ concerts: [listing] }).expect(200);

describe('a show postponed on the day it was to be played', () => {
  it.each([['with a start time', '2031-04-01T19:00:00Z'], ['with only a day', '2031-04-01T00:00:00Z']])('moves to its new date, %s', async (_n, was) => {
    prisma.concert.findUnique.mockResolvedValue(postponedStored(was));
    await sendPostponed(postponedListing());
    expect(prisma.concert.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ concert_date: new Date('2031-06-10T00:00:00Z') }) }));
  });

  it('moves to a new venue when it has only a day', async () => {
    prisma.concert.findUnique.mockResolvedValue(postponedStored('2031-04-01T00:00:00Z'));
    await sendPostponed(postponedListing({ concert_date: '2031-04-01T00:00:00Z', venue: 'Avicii Arena', latitude: '59.29', longitude: '18.0' }));
    expect(prisma.concert.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ venue: 'Avicii Arena' }) }));
  });

  // Pins the boundary: only exactly 00:00 UTC today counts as "no start time".
  it('does not move once its start time has passed', async () => {
    prisma.concert.findUnique.mockResolvedValue(postponedStored('2031-04-01T05:00:00Z'));
    await sendPostponed(postponedListing());
    const data = prisma.concert.update.mock.calls.map((c) => c[0].data);
    expect(data.some((d) => d.concert_date && d.concert_date.getTime() === new Date('2031-06-10T00:00:00Z').getTime())).toBe(false);
  });

  it('does not move when it was on an earlier day', async () => {
    prisma.concert.findUnique.mockResolvedValue(postponedStored('2031-03-31T00:00:00Z'));
    await sendPostponed(postponedListing());
    const data = prisma.concert.update.mock.calls.map((c) => c[0].data);
    expect(data.some((d) => d.concert_date && d.concert_date.getTime() === new Date('2031-06-10T00:00:00Z').getTime())).toBe(false);
  });
});
