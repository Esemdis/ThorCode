const prisma = require("../prisma/client");

// A "good" review counts toward the lock-in streak; a "bad" latest review flags the item.
// Rating is optional (swipe reviews record only a verdict): an unrated KEEP counts as
// good, an explicit low rating disqualifies it.
const isGood = (r) => r.verdict === "KEEP" && (r.rating == null || r.rating >= 4);
const isBad = (r) => r.verdict !== "KEEP" || (r.rating != null && r.rating <= 2);

// A review's place in a gear item's history: its trip's start date, or, for a
// trip with no dates, the moment the review was written. Ordering by the trip's
// start_date in SQL put undated trips last (Postgres sorts NULLs last), so one
// DITCH on an undated trip counted as the newest review forever and kept the
// item FLAGGED whatever came after it (THO-1113). NULLS FIRST would only move
// the same mistake to the other end. start_date is a calendar day read as
// midnight UTC, so a review written on a trip's first day sorts after it.
// Ties (two reviews on one trip date) go by created_at, then id.
const reviewSortKey = (r) => (r.trip_rel?.start_date ?? r.created_at).getTime();

function orderReviewsChronologically(reviews) {
  return [...reviews].sort((a, b) =>
    reviewSortKey(a) - reviewSortKey(b) ||
    a.created_at.getTime() - b.created_at.getTime() ||
    a.id - b.id);
}

// Recompute streak/lock/flag state for a gear item from its full review history,
// in trip chronological order. 3 consecutive good reviews → LOCKED; latest bad → FLAGGED.
// Items marked essential are always LOCKED regardless of review history.
//
// `client` is a transaction when the caller is inside one: a review saved in a
// transaction that holds a row lock must be recomputed on that same connection,
// or the recompute would not see the uncommitted review.
async function recomputeGearReviewStatus(gearItemId, client = prisma) {
  const gear = await client.gearItem.findUnique({ where: { id: gearItemId } });
  if (!gear) return null;

  const reviews = orderReviewsChronologically(await client.itemReview.findMany({
    where: { gear_item_id: gearItemId },
    include: { trip_rel: { select: { start_date: true } } },
  }));

  let streak = 0;
  for (let i = reviews.length - 1; i >= 0; i--) {
    if (isGood(reviews[i])) streak++;
    else break;
  }
  const latest = reviews[reviews.length - 1] || null;

  let status = null;
  if (gear.essential || streak >= 3) status = "LOCKED";
  else if (latest && isBad(latest)) status = "FLAGGED";

  return client.gearItem.update({
    where: { id: gearItemId },
    data: {
      review_status: status,
      review_streak: streak,
      review_count: reviews.length,
      last_review_at: latest ? latest.created_at : null,
    },
  });
}

module.exports = { recomputeGearReviewStatus, orderReviewsChronologically };
