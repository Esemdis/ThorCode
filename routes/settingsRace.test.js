import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import request from 'supertest';
import { buildApp, authHeader, installFakePrisma } from '../test/routeApp.js';

// THO-1276: both routes read User.settings, merged and wrote the whole object
// back, so of two changes at once one was lost and both answered 200.
//
// This fake keeps one user row and its row lock: a transaction that asks for
// FOR UPDATE waits for the one holding it, and a read that did not wait sees
// what is stored at that moment. test/integration/userSettings.test.js asks
// Postgres the same questions.
let settingsRaceRow;
let settingsRaceLock;
// Which client each user query ran on: 'global' or 'tx'.
let settingsRaceCalls;

const settingsRacePause = () => new Promise((resolve) => { setTimeout(resolve, 10); });

const settingsRaceUser = (client) => ({
  findUnique: async () => {
    settingsRaceCalls.push(`${client} read`);
    const seen = structuredClone(settingsRaceRow);
    await settingsRacePause();
    return seen;
  },
  update: async ({ data }) => {
    settingsRaceCalls.push(`${client} write`);
    await settingsRacePause();
    settingsRaceRow = { ...settingsRaceRow, ...structuredClone(data) };
    return structuredClone(settingsRaceRow);
  },
});

installFakePrisma({
  user: settingsRaceUser('global'),
  concert: {
    findUnique: async () => ({
      id: 300, on_sale: true, sold_out: false, ticket_sale_start: null, metadata: null, bands: [],
    }),
  },
  concertFollow: { upsert: async () => ({}) },
  $transaction: async (run) => {
    let release = () => {};
    const tx = {
      user: settingsRaceUser('tx'),
      $queryRaw: async (query) => {
        expect(query.sql).toMatch(/FROM "User" WHERE id = .* FOR UPDATE$/);
        settingsRaceCalls.push('tx lock');
        const held = settingsRaceLock;
        settingsRaceLock = new Promise((resolve) => { release = resolve; });
        await held;
        return [];
      },
    };
    try {
      return await run(tx);
    } finally {
      release();
    }
  },
});

const require = createRequire(import.meta.url);
const usersApp = buildApp(require('./users.js'), '/users');
const followsApp = buildApp(require('./data/notifications.js'));

const settingsRacePatch = (settings) =>
  request(usersApp).patch('/users/me/settings').set(...authHeader({ id: 'settings-race' })).send({ settings });
const settingsRaceFollow = (tz) =>
  request(followsApp).put('/notifications/follows/300').set(...authHeader({ id: 'settings-race' })).send({ tz });

const settingsRaceStatuses = async (...requests) => (await Promise.all(requests)).map((r) => r.status);

beforeEach(() => {
  settingsRaceRow = { id: 'settings-race', settings: { weeklyRecap: true } };
  settingsRaceLock = Promise.resolve();
  settingsRaceCalls = [];
});

describe('settings saved at the same time (THO-1276)', () => {
  it('keeps both of two different settings', async () => {
    expect(await settingsRaceStatuses(
      settingsRacePatch({ themeMode: 'dark' }),
      settingsRacePatch({ showPinBadges: true }),
    )).toEqual([200, 200]);

    expect(settingsRaceRow.settings).toEqual({ weeklyRecap: true, themeMode: 'dark', showPinBadges: true });
  });

  it('keeps a setting and the time zone a follow saves', async () => {
    expect(await settingsRaceStatuses(
      settingsRacePatch({ themeMode: 'dark' }),
      settingsRaceFollow('Europe/Stockholm'),
    )).toEqual([200, 200]);

    expect(settingsRaceRow.settings).toEqual({ weeklyRecap: true, themeMode: 'dark', timeZone: 'Europe/Stockholm' });
  });

  it('never lets a follow replace a time zone that was being saved as it arrived', async () => {
    // Whichever goes first, the settings screen's choice is the one that stays.
    await settingsRaceStatuses(settingsRacePatch({ timeZone: 'Europe/Oslo' }), settingsRaceFollow('Europe/Stockholm'));
    expect(settingsRaceRow.settings.timeZone).toBe('Europe/Oslo');
  });

  it('counts the limit on the merged result, so two changes cannot pass it together', async () => {
    settingsRaceRow.settings = Object.fromEntries(Array.from({ length: 49 }, (_, i) => [`k${i}`, i]));

    const statuses = await settingsRaceStatuses(settingsRacePatch({ a: 1 }), settingsRacePatch({ b: 1 }));

    expect(statuses.sort()).toEqual([200, 400]);
    expect(Object.keys(settingsRaceRow.settings)).toHaveLength(50);
  });

  it('takes the lock before it reads, and asks nothing of the global client', async () => {
    await settingsRacePatch({ themeMode: 'dark' });
    await settingsRaceFollow('Europe/Stockholm');
    expect(settingsRaceCalls).toEqual(['tx lock', 'tx read', 'tx write', 'tx lock', 'tx read', 'tx write']);
  });
});

describe('following a show when the settings are full', () => {
  it('still follows, and leaves the settings as they were', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const full = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, i]));
    settingsRaceRow.settings = full;

    const res = await settingsRaceFollow('Europe/Stockholm');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ concert_id: 300, tickets: 'on_sale' });
    expect(settingsRaceRow.settings).toEqual(full);
  });
});
