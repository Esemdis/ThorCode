import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import { buildApp, authHeader, installFakePrisma } from '../../test/routeApp.js';

const prisma = installFakePrisma({
  trip: { findFirst: vi.fn(async () => ({ id: 1 })) },
  tripItem: { findFirst: vi.fn(async () => null) },
  itemReview: { upsert: vi.fn(async () => ({ id: 1 })) },
});

const { default: router } = await import('./reviews.js');
const app = buildApp(router, '/travel/trips/:tripId/reviews');

describe('a gear review note of a megabyte (THO-981)', () => {
  it('is refused with a 400 naming the note, before anything is read or written', async () => {
    prisma.trip.findFirst = vi.fn(async () => ({ id: 1 }));
    prisma.tripItem.findFirst = vi.fn(async () => ({ id: 4, name: 'Shell', gear_item_id: null }));
    prisma.itemReview.upsert = vi.fn(async () => ({ id: 1 }));
    prisma.$transaction = vi.fn(async (cb) => cb(prisma));

    const res = await request(app)
      .post('/travel/trips/1/reviews')
      .set(...authHeader())
      .send({ trip_item_id: 4, verdict: 'KEEP', note: 'x'.repeat(1000000) });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/note/);
    expect(prisma.itemReview.upsert).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

/**
 * A stateful stand-in for the rows one gear review touches: one trip item,
 * the gear rows created for it, and the reviews. `$transaction` runs its
 * callbacks one at a time, which is what the row lock in the route buys on a
 * real database (the integration test checks the real thing).
 *
 * `barrier: true` makes tripItem.findFirst wait until it has been called twice
 * (or 50 ms have passed), so two submits that read the item outside any lock
 * both see it unlinked — the interleaving that created two gear rows.
 */
function makeReviewTxFake({ barrier = false } = {}) {
  const reviewGearTripItem = {
    id: 4, trip_id: 1, name: 'Shell', category: 'Clothing', url: null, worn: false, gear_item_id: null,
  };
  const gearRows = new Map();
  let nextGearId = 100;

  let reviewGearBarrierCalls = 0;
  let releaseReviewGearBarrier;
  const reviewGearBarrier = new Promise((resolve) => {
    releaseReviewGearBarrier = resolve;
    setTimeout(resolve, 50);
  });

  prisma.trip.findFirst = vi.fn(async () => ({ id: 1 }));
  prisma.tripItem.findFirst = vi.fn(async ({ where }) => {
    const found = where.id === reviewGearTripItem.id && where.trip_id === reviewGearTripItem.trip_id
      ? { ...reviewGearTripItem }
      : null;
    if (barrier) {
      reviewGearBarrierCalls++;
      if (reviewGearBarrierCalls >= 2) releaseReviewGearBarrier();
      await reviewGearBarrier;
    }
    return found;
  });
  prisma.tripItem.update = vi.fn(async ({ where, data }) => {
    if (where.id !== reviewGearTripItem.id) throw Object.assign(new Error('not found'), { code: 'P2025' });
    Object.assign(reviewGearTripItem, data);
    return { ...reviewGearTripItem };
  });
  prisma.gearItem = {
    create: vi.fn(async ({ data }) => {
      const row = { id: nextGearId++, essential: false, review_status: null, ...data };
      gearRows.set(row.id, row);
      return { ...row };
    }),
    findUnique: vi.fn(async ({ where }) => (gearRows.has(where.id) ? { ...gearRows.get(where.id) } : null)),
    update: vi.fn(async ({ where, data }) => {
      const row = gearRows.get(where.id);
      if (!row) throw Object.assign(new Error('not found'), { code: 'P2025' });
      Object.assign(row, data);
      return { ...row };
    }),
  };
  prisma.itemReview.upsert = vi.fn(async ({ create }) => ({ id: 1, ...create }));
  prisma.itemReview.findMany = vi.fn(async () => []);
  prisma.$queryRaw = vi.fn(async () => []);

  let reviewTxChain = Promise.resolve();
  prisma.$transaction = vi.fn((cb) => {
    const run = reviewTxChain.then(() => cb(prisma));
    reviewTxChain = run.catch(() => {});
    return run;
  });

  return { reviewGearTripItem, gearRows };
}

const submitGearReview = (body) => request(app)
  .post('/travel/trips/1/reviews')
  .set(...authHeader())
  .send({ trip_item_id: 4, verdict: 'KEEP', add_to_gear: true, ...body });

const submitEssential = () => request(app)
  .post('/travel/trips/1/reviews/essential')
  .set(...authHeader())
  .send({ trip_item_id: 4 });

describe('saving a gear review (THO-1113)', () => {
  it('add_to_gear creates exactly one gear row and links the trip item to it', async () => {
    const { reviewGearTripItem, gearRows } = makeReviewTxFake();

    const res = await submitGearReview();

    expect(res.status).toBe(201);
    expect(prisma.gearItem.create).toHaveBeenCalledTimes(1);
    expect(gearRows.size).toBe(1);
    const [gearId] = gearRows.keys();
    expect(reviewGearTripItem.gear_item_id).toBe(gearId);
    expect(res.body.data.created_gear_item.id).toBe(gearId);
    expect(res.body.data.gear_item.id).toBe(gearId);
    expect(res.body.data.review.gear_item_id).toBe(gearId);
  });

  it('a double submit of add_to_gear creates one gear row; the second links to it', async () => {
    // Two submits that both read the item before either linked it each made a
    // gear row, and the second link orphaned the first. The barrier holds both
    // reads open together, which is the interleaving that did it.
    const { reviewGearTripItem, gearRows } = makeReviewTxFake({ barrier: true });

    const answers = await Promise.all([submitGearReview(), submitGearReview()]);

    expect(answers.map((r) => r.status)).toEqual([201, 201]);
    expect(prisma.gearItem.create).toHaveBeenCalledTimes(1);
    expect(gearRows.size).toBe(1);
    const [gearId] = gearRows.keys();
    expect(reviewGearTripItem.gear_item_id).toBe(gearId);
    const created = answers.map((r) => r.body.data.created_gear_item);
    expect(created.filter(Boolean)).toHaveLength(1);
    expect(created.filter((c) => c === null)).toHaveLength(1);
    expect(answers.map((r) => r.body.data.review.gear_item_id)).toEqual([gearId, gearId]);
  });

  it('locks the trip item row before reading it', async () => {
    makeReviewTxFake();

    await submitGearReview();

    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const [lock] = prisma.$queryRaw.mock.calls[0];
    expect(lock.sql).toMatch(/FROM "TripItem"/);
    expect(lock.sql).toMatch(/FOR UPDATE/);
    expect(lock.values).toEqual([4, 1]);
    expect(prisma.$queryRaw.mock.invocationCallOrder[0])
      .toBeLessThan(prisma.tripItem.findFirst.mock.invocationCallOrder[0]);
  });

  it('answers 404 for an item that is not on the trip, and writes nothing', async () => {
    makeReviewTxFake();

    const res = await submitGearReview({ trip_item_id: 99 });

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Trip item not found');
    expect(prisma.gearItem.create).not.toHaveBeenCalled();
    expect(prisma.itemReview.upsert).not.toHaveBeenCalled();
  });

  it('a double submit of /essential creates one gear row', async () => {
    const { reviewGearTripItem, gearRows } = makeReviewTxFake({ barrier: true });

    const answers = await Promise.all([submitEssential(), submitEssential()]);

    expect(answers.map((r) => r.status)).toEqual([201, 201]);
    expect(prisma.gearItem.create).toHaveBeenCalledTimes(1);
    expect(gearRows.size).toBe(1);
    const [gear] = gearRows.values();
    expect(reviewGearTripItem.gear_item_id).toBe(gear.id);
    expect(gear.essential).toBe(true);
    expect(gear.review_status).toBe('LOCKED');
    expect(answers.map((r) => r.body.data.created_gear_item).filter(Boolean)).toHaveLength(1);
    expect(answers.map((r) => r.body.data.trip_item_id)).toEqual([4, 4]);
  });
});
