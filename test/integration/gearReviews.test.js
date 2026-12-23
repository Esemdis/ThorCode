/**
 * Gear reviews (THO-1113) against Postgres.
 *
 * The unit tests fake Prisma, and there the row lock is a `$transaction` fake
 * that runs callbacks one at a time. Only a real database shows what that
 * stands for: two submits of one review at the same moment create one gear
 * row and one review, and neither fails on the (trip_id, trip_item_id) key.
 *
 * Skipped unless INTEGRATION_DATABASE_URL is set; see regressions.test.js.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import express from 'express';
import request from 'supertest';

const url = process.env.INTEGRATION_DATABASE_URL;
const require = createRequire(import.meta.url);

describe.skipIf(!url)('gear reviews', () => {
  let prisma;
  let app;
  let signJWT;
  const RUN = `gr${Date.now()}`;

  const token = (id) => `Bearer ${signJWT({ user: { id, email: `${id}@example.test`, role: 'USER' } })}`;

  beforeAll(() => {
    process.env.DATABASE_URL = url;
    process.env.JWT_SECRET ||= 'integration-secret';
    prisma = require('../../prisma/client.js');
    signJWT = require('../../auth/signJWT.js');
    app = express().use(express.json())
      .use('/travel/trips/:tripId/reviews', require('../../routes/travel/reviews.js'))
      // After the reviews mount: /travel/trips also matches /:tripId/reviews paths.
      .use('/travel/trips', require('../../routes/travel/trips.js'));
  });

  afterAll(async () => {
    // Trip items and reviews go with their trips (onDelete: Cascade).
    const users = { startsWith: RUN };
    await prisma.itemReview.deleteMany({ where: { user_id: users } });
    await prisma.trip.deleteMany({ where: { user_id: users } });
    await prisma.gearItem.deleteMany({ where: { user_id: users } });
    await prisma.user.deleteMany({ where: { id: users } });
    await prisma.$disconnect();
  });

  // A user with one trip holding one ad-hoc item (not yet in the gear catalog).
  async function makeGearReviewTrip(tag, { startDate = '2026-06-01' } = {}) {
    const user = await prisma.user.create({ data: { id: `${RUN}-${tag}`, email: `${RUN}-${tag}@example.test` } });
    const trip = await prisma.trip.create({
      data: { user_id: user.id, name: `${RUN} ${tag}`, start_date: startDate ? new Date(startDate) : null },
    });
    const item = await prisma.tripItem.create({ data: { trip_id: trip.id, name: `${RUN} shell` } });
    return { user, trip, item };
  }

  const review = (user, trip, body) => request(app)
    .post(`/travel/trips/${trip.id}/reviews`)
    .set('Authorization', token(user.id))
    .send(body);

  it('creates one gear row when add_to_gear is submitted twice at the same moment', async () => {
    const { user, trip, item } = await makeGearReviewTrip('race');
    const body = { trip_item_id: item.id, verdict: 'KEEP', add_to_gear: true };

    const answers = await Promise.all([review(user, trip, body), review(user, trip, body)]);

    expect(answers.map((r) => r.status)).toEqual([201, 201]);
    const gear = await prisma.gearItem.findMany({ where: { user_id: user.id } });
    expect(gear).toHaveLength(1);
    const linked = await prisma.tripItem.findUnique({ where: { id: item.id } });
    expect(linked.gear_item_id).toBe(gear[0].id);
    expect(answers.map((r) => r.body.data.created_gear_item).filter(Boolean)).toHaveLength(1);
  });

  it('saves one review when a first review is submitted twice, with no unique-key error', async () => {
    const { user, trip, item } = await makeGearReviewTrip('first');
    const body = { trip_item_id: item.id, verdict: 'REPLACE' };

    const answers = await Promise.all([review(user, trip, body), review(user, trip, body)]);

    expect(answers.map((r) => r.status)).toEqual([201, 201]);
    expect(await prisma.itemReview.count({ where: { trip_id: trip.id, trip_item_id: item.id } })).toBe(1);
  });

  it('no longer keeps gear FLAGGED for an old DITCH on an undated trip once a later trip says KEEP', async () => {
    const undated = await makeGearReviewTrip('undated', { startDate: null });
    const ditch = await review(undated.user, undated.trip, {
      trip_item_id: undated.item.id, verdict: 'DITCH', add_to_gear: true,
    });
    expect(ditch.body.data.gear_item.review_status).toBe('FLAGGED');
    const gearId = ditch.body.data.gear_item.id;

    // A later, dated trip by the same user that packs the same gear item.
    const dated = await prisma.trip.create({
      data: { user_id: undated.user.id, name: `${RUN} dated`, start_date: new Date('2099-01-01') },
    });
    const datedItem = await prisma.tripItem.create({
      data: { trip_id: dated.id, name: `${RUN} shell`, gear_item_id: gearId },
    });
    const keep = await review(undated.user, dated, { trip_item_id: datedItem.id, verdict: 'KEEP' });

    expect(keep.status).toBe(201);
    expect(keep.body.data.gear_item.review_status).toBeNull();
    expect(keep.body.data.gear_item.review_streak).toBe(1);
    expect(keep.body.data.gear_item.review_count).toBe(2);
  });

  // The only test of the real cascade: the unit fake removes reviews by hand.
  it('clears the flag on gear when the trip holding its only review is deleted (THO-1316)', async () => {
    const { user, trip, item } = await makeGearReviewTrip('deltrip');
    const ditch = await review(user, trip, { trip_item_id: item.id, verdict: 'DITCH', add_to_gear: true });
    const gearId = ditch.body.data.gear_item.id;
    expect(ditch.body.data.gear_item.review_status).toBe('FLAGGED');

    const res = await request(app).delete(`/travel/trips/${trip.id}`).set('Authorization', token(user.id));

    expect(res.status).toBe(200);
    const gear = await prisma.gearItem.findUnique({ where: { id: gearId } });
    expect(gear).toMatchObject({ review_status: null, review_count: 0, last_review_at: null });
  });
});
