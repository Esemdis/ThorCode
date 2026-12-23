/**
 * Settings saved at the same time (THO-1276) against Postgres.
 *
 * routes/settingsRace.test.js fakes the row lock. Only a real database shows
 * that the lock the routes take makes the second change wait and then read
 * what the first one wrote. Before it, 19 of 20 pairs lost a change, so each
 * race runs several times: one lucky round must not pass for a fix.
 *
 * Skipped unless INTEGRATION_DATABASE_URL is set; see regressions.test.js.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import express from 'express';
import request from 'supertest';

const url = process.env.INTEGRATION_DATABASE_URL;
const require = createRequire(import.meta.url);

describe.skipIf(!url)('settings saved at the same time', () => {
  let prisma;
  let app;
  let signJWT;
  let concert;
  const RUN = `us${Date.now()}`;
  const ROUNDS = 10;

  const token = (id) => `Bearer ${signJWT({ user: { id, email: `${id}@example.test`, role: 'USER' } })}`;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    process.env.JWT_SECRET ||= 'integration-secret';
    prisma = require('../../prisma/client.js');
    signJWT = require('../../auth/signJWT.js');
    app = express().use(express.json())
      .use('/users', require('../../routes/users.js'))
      .use('/data/concerts', require('../../routes/data/notifications.js'));
    concert = await prisma.concert.create({
      data: {
        country: 'XS', city: `${RUN} Stockholm`, venue: 'Fållan', created_at: new Date(), on_sale: true,
        concert_date: new Date('2099-02-13T18:45:00Z'),
      },
    });
  });

  afterAll(async () => {
    // The follows go with their users and the concert (onDelete: Cascade).
    await prisma.user.deleteMany({ where: { id: { startsWith: RUN } } });
    await prisma.concert.deleteMany({ where: { id: concert.id } });
    await prisma.$disconnect();
  });

  const makeSettingsUser = (tag, settings = { weeklyRecap: true }) =>
    prisma.user.create({ data: { id: `${RUN}-${tag}`, email: `${RUN}-${tag}@example.test`, settings } });
  const storedSettingsOf = async (user) =>
    (await prisma.user.findUnique({ where: { id: user.id }, select: { settings: true } })).settings;

  const patchSettings = (user, settings) => request(app)
    .patch('/users/me/settings').set('Authorization', token(user.id)).send({ settings });
  const followWithZone = (user, tz) => request(app)
    .put(`/data/concerts/notifications/follows/${concert.id}`).set('Authorization', token(user.id)).send({ tz });

  it('keeps both of two different settings', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const user = await makeSettingsUser(`patch${round}`);

      const answers = await Promise.all([
        patchSettings(user, { themeMode: 'dark' }),
        patchSettings(user, { showPinBadges: true }),
      ]);

      expect(answers.map((r) => r.status)).toEqual([200, 200]);
      expect(await storedSettingsOf(user)).toEqual({ weeklyRecap: true, themeMode: 'dark', showPinBadges: true });
    }
  });

  it('keeps a setting and the time zone a follow saves', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const user = await makeSettingsUser(`follow${round}`);

      const answers = await Promise.all([
        followWithZone(user, 'Europe/Stockholm'),
        patchSettings(user, { themeMode: 'dark' }),
        patchSettings(user, { showPinBadges: true }),
      ]);

      expect(answers.map((r) => r.status)).toEqual([200, 200, 200]);
      expect(await storedSettingsOf(user)).toEqual({
        weeklyRecap: true, themeMode: 'dark', showPinBadges: true, timeZone: 'Europe/Stockholm',
      });
    }
  });

  it('never lets a follow replace a time zone saved at the same moment', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const user = await makeSettingsUser(`zone${round}`);
      await Promise.all([followWithZone(user, 'Europe/Stockholm'), patchSettings(user, { timeZone: 'Europe/Oslo' })]);
      expect((await storedSettingsOf(user)).timeZone).toBe('Europe/Oslo');
    }
  });

  it('refuses the one of two changes that would pass the key limit', async () => {
    const user = await makeSettingsUser('limit', Object.fromEntries(Array.from({ length: 49 }, (_, i) => [`k${i}`, i])));

    const answers = await Promise.all([patchSettings(user, { a: 1 }), patchSettings(user, { b: 1 })]);

    expect(answers.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(Object.keys(await storedSettingsOf(user))).toHaveLength(50);
  });
});
