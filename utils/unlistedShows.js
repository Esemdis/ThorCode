/**
 * A followed show that a reconcile removed, kept until its followers have been
 * told (THO-1273).
 *
 * The follows cascade with the concert, so deleting it in the reconcile threw
 * away both the show and the only record of who wanted to hear about it. The
 * concert is held back instead, with every follow marked UNLISTED, and
 * utils/ticketAlerts.js sends the message and then settles the follow here. The
 * last one out takes the concert with it.
 *
 * The mark is explicit because having no bands does not prove a show was
 * removed: /bulk can store one whose band ids no longer resolve, and one
 * somebody attended is kept without any.
 */
const { Prisma } = require('@prisma/client');

// ConcertFollow.told_state for a follower still owed "No longer listed". Beside
// the states of utils/ticketState.js, and never one ticketState returns.
const UNLISTED = 'unlisted';

// A follow, a band link and an attendance each take a KEY SHARE lock on the
// concert they point at, so none can appear between reading what is on the show
// and deleting it. Without this, one committed in between goes with the
// cascade. In id order, so two of these cannot deadlock.
const lockConcerts = (tx, ids) =>
  tx.$queryRaw(Prisma.sql`SELECT id FROM "Concert" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`);

/**
 * Hold back the orphans somebody follows, and mark those follows as owed.
 *
 * @param {object} tx - the reconcile's transaction, so a rollback undoes the marks
 * @param {number[]} orphanIds - concerts the reconcile would delete
 * @returns {Promise<number[]>} the ones nobody follows, to delete as before
 */
async function holdFollowedShows(tx, orphanIds) {
  if (orphanIds.length === 0) return [];
  await lockConcerts(tx, orphanIds);
  const follows = await tx.concertFollow.findMany({
    where: { concert_id: { in: orphanIds } },
    select: { concert_id: true },
  });
  const held = new Set(follows.map((f) => f.concert_id));
  if (held.size > 0) {
    await tx.concertFollow.updateMany({
      where: { concert_id: { in: [...held] } },
      data: { told_state: UNLISTED },
    });
  }
  return orphanIds.filter((id) => !held.has(id));
}

/**
 * Delete a held show once nobody is waiting to hear about it. The caller holds
 * the lock on its row.
 */
async function sweepHeldShow(tx, concertId) {
  const show = await tx.concert.findUnique({
    where: { id: concertId },
    select: {
      bands: { select: { band: true }, take: 1 },
      attendances: { select: { id: true }, take: 1 },
      follows: { select: { told_state: true } },
    },
  });
  if (!show || show.bands.length > 0 || show.attendances.length > 0) return;
  if (show.follows.length === 0) {
    await tx.concert.deleteMany({ where: { id: concertId } });
  } else if (show.follows.every((f) => f.told_state !== UNLISTED)) {
    // Followed while it was being held, so never marked. Nothing else would
    // come back for these, and the show would sit here for good.
    await tx.concertFollow.updateMany({ where: { concert_id: concertId }, data: { told_state: UNLISTED } });
  }
}

/**
 * Drop one follow of a held show, and the show with it if that was the last.
 *
 * Does nothing when the show has bands again: it was listed again after the
 * follow was read, and the next alert run takes the mark off.
 *
 * @param {object} prisma
 * @param {{user_id: string, concert_id: number}} follow
 */
async function settleUnlisted(prisma, { user_id, concert_id }) {
  await prisma.$transaction(async (tx) => {
    await lockConcerts(tx, [concert_id]);
    const relisted = await tx.concertBandReference.findFirst({ where: { concert: concert_id }, select: { band: true } });
    if (relisted) return;
    await tx.concertFollow.deleteMany({ where: { user_id, concert_id } });
    await sweepHeldShow(tx, concert_id);
  });
}

module.exports = { UNLISTED, holdFollowedShows, settleUnlisted, sweepHeldShow };
