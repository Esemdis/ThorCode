/**
 * An admin fixes a show by hand (THO-998), against Postgres: the Venue row and
 * the shows filed under it move together, and a renamed venue finds or makes
 * its own Venue row instead of renaming the shared one.
 *
 * Skipped unless INTEGRATION_DATABASE_URL is set; see regressions.test.js.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import express from 'express';
import request from 'supertest';

const url = process.env.INTEGRATION_DATABASE_URL;
const require = createRequire(import.meta.url);

describe.skipIf(!url)('PATCH /data/concerts/concerts/:id', () => {
  let prisma;
  let app;
  let adminHeader;
  let userHeader;
  const RUN = `ce${Date.now()}`;
  // A country of its own, so no other test's rows are in reach.
  const COUNTRY = 'XE';

  beforeAll(() => {
    process.env.DATABASE_URL = url;
    process.env.JWT_SECRET ||= 'integration-secret';
    prisma = require('../../prisma/client.js');
    const jwt = require('jsonwebtoken');
    app = express().use(express.json()).use('/data/concerts', require('../../routes/data/bands.js'));
    // Not a login token (no `kind`), so it needs no account row (THO-898), and
    // it has an `exp`: one with neither `exp` nor `jti` is refused (THO-1016).
    const token = (role) => `Bearer ${jwt.sign({ id: `${RUN}-${role}`, role, service: 'integration' }, process.env.JWT_SECRET, { expiresIn: '1h' })}`;
    adminHeader = ['Authorization', token('ADMIN')];
    userHeader = ['Authorization', token('USER')];
  });

  afterAll(async () => {
    await prisma.concert.deleteMany({ where: { country: COUNTRY } });
    await prisma.venue.deleteMany({ where: { city_rel: { country: COUNTRY } } });
    await prisma.city.deleteMany({ where: { country: COUNTRY } });
    await prisma.$disconnect();
  });

  const makeShow = async (city, venueRow, venueText, extra = {}) => prisma.concert.create({
    data: {
      country: COUNTRY, city: city.name, city_id: city.id, venue: venueText, venue_id: venueRow,
      created_at: new Date(), on_sale: false, latitude: '10', longitude: '20',
      concert_date: new Date('2031-06-01T19:00:00Z'), ...extra,
    },
  });
  const patch = (id, body, header = adminHeader) => request(app).patch(`/data/concerts/concerts/${id}`).set(...header).send(body);

  it('moves a show, its Venue row and the other shows at that venue, and leaves other venues alone', async () => {
    const city = await prisma.city.create({ data: { name: `${RUN} Oslo`, country: COUNTRY } });
    const venueMatch = require('../../utils/venueMatch.js');
    const sentrum = await venueMatch.venueId(prisma, { name: 'Sentrum Scene', cityId: city.id, latitude: 1, longitude: 2 });
    const rockefeller = await venueMatch.venueId(prisma, { name: 'Rockefeller', cityId: city.id, latitude: 3, longitude: 4 });
    const [a, b, c, other] = await Promise.all([
      makeShow(city, sentrum, 'Sentrum Scene'),
      makeShow(city, sentrum, 'SENTRUM SCENE '),
      makeShow(city, sentrum, 'Sentrum', { concert_date: new Date('2020-01-01T19:00:00Z') }),
      makeShow(city, rockefeller, 'Rockefeller', { latitude: '3', longitude: '4' }),
    ]);

    expect((await patch(a.id, { latitude: 59.9139, longitude: 10.7522 }, userHeader)).status).toBe(403);
    const res = await patch(a.id, { latitude: 59.9139, longitude: '10.7522' });

    expect(res.status).toBe(200);
    expect([...res.body.moved_ids].sort()).toEqual([b.id, c.id].sort());
    expect(res.body.concert).toMatchObject({ id: a.id, latitude: '59.9139', longitude: '10.7522' });
    const rows = await prisma.concert.findMany({ where: { id: { in: [a.id, b.id, c.id, other.id] } } });
    // The four were created at once, so their ids are in no particular order.
    const stored = [a, b, c, other].map((show) => rows.find((r) => r.id === show.id));
    expect(stored.map((s) => [s.latitude, s.longitude])).toEqual([
      ['59.9139', '10.7522'], ['59.9139', '10.7522'], ['59.9139', '10.7522'], ['3', '4'],
    ]);
    expect(await prisma.venue.findUnique({ where: { id: sentrum } })).toMatchObject({ latitude: 59.9139, longitude: 10.7522 });
    expect(await prisma.venue.findUnique({ where: { id: rockefeller } })).toMatchObject({ latitude: 3, longitude: 4 });
  });

  it('points a renamed venue at a Venue of its own, and leaves the shared one and its other shows alone', async () => {
    const city = await prisma.city.create({ data: { name: `${RUN} Bergen`, country: COUNTRY } });
    const venueMatch = require('../../utils/venueMatch.js');
    const grieg = await venueMatch.venueId(prisma, { name: 'Grieghallen', cityId: city.id, latitude: 5, longitude: 6 });
    const wrong = await makeShow(city, grieg, 'Grieghallen');
    const stays = await makeShow(city, grieg, 'Grieghallen');

    const res = await patch(wrong.id, { venue: '  Forum Scene ' });

    expect(res.status).toBe(200);
    expect(res.body.moved_ids).toEqual([]);
    const moved = await prisma.concert.findUnique({ where: { id: wrong.id }, include: { venue_rel: true } });
    expect(moved.venue).toBe('Forum Scene');
    expect(moved.venue_id).not.toBe(grieg);
    expect(moved.venue_rel).toMatchObject({ name: 'Forum Scene', city_id: city.id, latitude: null, longitude: null });
    // The pin stays until an admin sends a position.
    expect(moved).toMatchObject({ latitude: '10', longitude: '20' });
    expect(await prisma.concert.findUnique({ where: { id: stays.id } })).toMatchObject({ venue: 'Grieghallen', venue_id: grieg });
    expect(await prisma.venue.findUnique({ where: { id: grieg } })).toMatchObject({ name: 'Grieghallen', latitude: 5, longitude: 6 });

    // A name that folds to a Venue already there finds it rather than making a second.
    const again = await patch(stays.id, { venue: 'FORUM  scene' });
    expect(again.status).toBe(200);
    expect((await prisma.concert.findUnique({ where: { id: stays.id } })).venue_id).toBe(moved.venue_id);
    expect(await prisma.venue.count({ where: { city_id: city.id } })).toBe(2);
  });

  it('moves the date of a show that has already happened, keeping its time of day', async () => {
    const city = await prisma.city.create({ data: { name: `${RUN} Stavanger`, country: COUNTRY } });
    const past = await makeShow(city, null, 'Folken', { concert_date: new Date('2019-03-04T18:30:00Z') });

    const res = await patch(past.id, { concert_date: '2019-03-05' });

    expect(res.status).toBe(200);
    expect((await prisma.concert.findUnique({ where: { id: past.id } })).concert_date.toISOString()).toBe('2019-03-05T18:30:00.000Z');
  });

  it('answers 404 for no such show and 400 for a body it cannot use', async () => {
    expect((await patch(2147483000, { venue: 'X' })).status).toBe(404);
    const city = await prisma.city.create({ data: { name: `${RUN} Trondheim`, country: COUNTRY } });
    const show = await makeShow(city, null, 'Olavshallen');
    expect((await patch(show.id, {})).status).toBe(400);
    expect((await patch(show.id, { latitude: 100, longitude: 0 })).status).toBe(400);
    expect(await prisma.concert.findUnique({ where: { id: show.id } })).toMatchObject({ venue: 'Olavshallen', latitude: '10' });
  });
});
