import { describe, it, expect, vi } from 'vitest';
import { installFakePrisma } from '../test/routeApp.js';

// reviewStatus requires prisma/client at import time; the tests pass their own
// client to recomputeGearReviewStatus, so the global one is never called.
installFakePrisma({});
const { orderReviewsChronologically, recomputeGearReviewStatus } = await import('./reviewStatus.js');

const reviewStatusDay = (iso) => new Date(`${iso}T00:00:00.000Z`);
const reviewStatusAt = (iso) => new Date(iso);

function makeReviewStatusClient(gear, reviews) {
  return {
    gearItem: {
      findUnique: vi.fn(async () => ({ ...gear })),
      update: vi.fn(async ({ data }) => ({ ...gear, ...data })),
    },
    itemReview: { findMany: vi.fn(async () => reviews) },
  };
}

describe('orderReviewsChronologically (THO-1113)', () => {
  it('places a review on an undated trip by when it was written, not after every dated one', () => {
    const undatedDitch = { id: 1, verdict: 'DITCH', created_at: reviewStatusAt('2026-01-10T12:00:00Z'), trip_rel: { start_date: null } };
    const laterKeep = { id: 2, verdict: 'KEEP', created_at: reviewStatusAt('2026-03-05T12:00:00Z'), trip_rel: { start_date: reviewStatusDay('2026-03-01') } };

    expect(orderReviewsChronologically([undatedDitch, laterKeep]).map((r) => r.id)).toEqual([1, 2]);
    expect(orderReviewsChronologically([laterKeep, undatedDitch]).map((r) => r.id)).toEqual([1, 2]);
  });

  it('keeps dated reviews in trip order when they were written out of order', () => {
    // Reviewing an older trip late must not make it the newest review.
    const summerTrip = { id: 1, created_at: reviewStatusAt('2026-09-01T00:00:00Z'), trip_rel: { start_date: reviewStatusDay('2026-07-01') } };
    const springTrip = { id: 2, created_at: reviewStatusAt('2026-10-01T00:00:00Z'), trip_rel: { start_date: reviewStatusDay('2026-04-01') } };

    expect(orderReviewsChronologically([summerTrip, springTrip]).map((r) => r.id)).toEqual([2, 1]);
  });

  it('breaks a tie between trips starting the same day by when each review was written', () => {
    const second = { id: 1, created_at: reviewStatusAt('2026-05-10T09:00:00Z'), trip_rel: { start_date: reviewStatusDay('2026-05-01') } };
    const first = { id: 2, created_at: reviewStatusAt('2026-05-09T09:00:00Z'), trip_rel: { start_date: reviewStatusDay('2026-05-01') } };

    expect(orderReviewsChronologically([second, first]).map((r) => r.id)).toEqual([2, 1]);
  });

  it('returns a new array and leaves the one it was given alone', () => {
    const reviews = [
      { id: 1, created_at: reviewStatusAt('2026-02-01T00:00:00Z'), trip_rel: { start_date: null } },
      { id: 2, created_at: reviewStatusAt('2026-01-01T00:00:00Z'), trip_rel: { start_date: null } },
    ];
    const ordered = orderReviewsChronologically(reviews);

    expect(ordered).not.toBe(reviews);
    expect(reviews.map((r) => r.id)).toEqual([1, 2]);
  });
});

describe('recomputeGearReviewStatus with an undated trip (THO-1113)', () => {
  it('no longer keeps an item FLAGGED for an old DITCH on an undated trip once a later trip says KEEP', async () => {
    const client = makeReviewStatusClient({ id: 7, essential: false }, [
      { id: 2, verdict: 'KEEP', rating: null, created_at: reviewStatusAt('2026-03-05T12:00:00Z'), trip_rel: { start_date: reviewStatusDay('2026-03-01') } },
      { id: 1, verdict: 'DITCH', rating: null, created_at: reviewStatusAt('2026-01-10T12:00:00Z'), trip_rel: { start_date: null } },
    ]);

    const gear = await recomputeGearReviewStatus(7, client);

    expect(gear.review_status).toBeNull();
    expect(gear.review_streak).toBe(1);
    expect(gear.review_count).toBe(2);
    expect(gear.last_review_at).toEqual(reviewStatusAt('2026-03-05T12:00:00Z'));
  });

  it('still flags an item whose newest review, on an undated trip, is a DITCH', async () => {
    const client = makeReviewStatusClient({ id: 7, essential: false }, [
      { id: 1, verdict: 'KEEP', rating: null, created_at: reviewStatusAt('2026-03-05T12:00:00Z'), trip_rel: { start_date: reviewStatusDay('2026-03-01') } },
      { id: 2, verdict: 'DITCH', rating: null, created_at: reviewStatusAt('2026-04-10T12:00:00Z'), trip_rel: { start_date: null } },
    ]);

    const gear = await recomputeGearReviewStatus(7, client);

    expect(gear.review_status).toBe('FLAGGED');
  });

  it('reads and writes through the client it is given, asking for each review trip start date', async () => {
    const client = makeReviewStatusClient({ id: 7, essential: true }, []);

    const gear = await recomputeGearReviewStatus(7, client);

    expect(gear.review_status).toBe('LOCKED');
    expect(client.itemReview.findMany).toHaveBeenCalledWith({
      where: { gear_item_id: 7 },
      include: { trip_rel: { select: { start_date: true } } },
    });
    expect(client.gearItem.update).toHaveBeenCalledTimes(1);
  });
});
