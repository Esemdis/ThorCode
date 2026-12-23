import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import request from 'supertest';
import { buildApp, authHeader, installFakePrisma } from '../test/routeApp.js';

// THO-1115: PATCH /users/me/settings merged whatever it was sent, and the
// body limit is 10 MB, so a 5,000-key body answered 200 and grew the row.
const prisma = installFakePrisma({
  user: { findUnique: vi.fn(), update: vi.fn() },
  $queryRaw: vi.fn(async () => []),
  $transaction: vi.fn(async (run) => run(prisma)),
});

const require = createRequire(import.meta.url);
const router = require('./users.js');
const app = buildApp(router, '/users');

// The limiters on these routes are per account and module-level.
let settingsLimitsAccountCounter = 0;
const settingsLimitsAuth = () => authHeader({ id: `settings-limits-${++settingsLimitsAccountCounter}` });

const settingsLimitsKeys = (n, prefix = 'k') =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${i}`, i]));

// Every key concert-map and travel-bag store.
const settingsLimitsRealClientBlob = {
  themeMode: 'dark',
  weatherDetail: 'detailed',
  timelineEnabled: true,
  showPinBadges: true,
  reachableMode: 'train',
  playlistService: 'spotify',
  weeklyRecap: true,
  timeZone: 'America/Argentina/ComodRivadavia',
  homeCityId: 123456,
  travelExportLoadout: {
    columns: Array.from({ length: 17 }, (_, i) => `column${i}`),
    orderBy: 'category',
    includeWorn: true,
    includeNotPacked: true,
    summary: true,
  },
  travelExportTrip: {
    columns: Array.from({ length: 17 }, (_, i) => `column${i}`),
    orderBy: 'category',
    includeWorn: true,
    includeNotPacked: true,
    summary: true,
  },
};

function storedSettings(settings) {
  prisma.user.findUnique.mockResolvedValue({ settings });
  prisma.user.update.mockImplementation(async ({ data }) => ({ id: 1, settings: data.settings }));
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('PATCH /me/settings size bounds (THO-1115)', () => {
  it('refuses a 5,000-key body that used to answer 200 (THO-1115)', async () => {
    storedSettings({});
    const res = await request(app)
      .patch('/users/me/settings')
      .set(...settingsLimitsAuth())
      .send({ settings: settingsLimitsKeys(5000) });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('settings can hold at most 50 keys');
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('counts the keys already stored, not only the ones sent', async () => {
    storedSettings(settingsLimitsKeys(50));
    const res = await request(app)
      .patch('/users/me/settings')
      .set(...settingsLimitsAuth())
      .send({ settings: { oneMore: 1 } });

    expect(res.status).toBe(400);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('lets a full account overwrite a key it already has', async () => {
    storedSettings(settingsLimitsKeys(50));
    const res = await request(app)
      .patch('/users/me/settings')
      .set(...settingsLimitsAuth())
      .send({ settings: { k0: 'changed' } });

    expect(res.status).toBe(200);
    expect(prisma.user.update).toHaveBeenCalledOnce();
  });

  it('still saves every real concert-map and travel-bag setting', async () => {
    storedSettings({});
    const res = await request(app)
      .patch('/users/me/settings')
      .set(...settingsLimitsAuth())
      .send({ settings: settingsLimitsRealClientBlob });

    expect(res.status).toBe(200);
    expect(prisma.user.update.mock.calls[0][0].data.settings).toEqual(settingsLimitsRealClientBlob);
  });

  it('refuses one value larger than 16 KB', async () => {
    storedSettings({});
    const res = await request(app)
      .patch('/users/me/settings')
      .set(...settingsLimitsAuth())
      .send({ settings: { note: 'x'.repeat(17 * 1024) } });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('settings can be at most 16 KB');
    expect(prisma.user.update).not.toHaveBeenCalled();
  });
});
