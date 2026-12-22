/**
 * The email digest's window, against Postgres (THO-1275).
 *
 * The digest lost a day's shows when a read failed after it had moved its
 * cursor, and lost a show whose transaction was still open when it ran: the row
 * is stamped before it commits, so that run could not see it and the next one
 * started after it. A fake client has no uncommitted row to miss, which is why
 * this is here.
 *
 * Other rows in the database may fall in the window too, so every check counts
 * only the mail to this run's own user, and the cursor is put back afterwards.
 *
 * Skipped unless INTEGRATION_DATABASE_URL is set; see regressions.test.js.
 */
import {
  describe, it, expect, beforeAll, beforeEach, afterAll, vi,
} from 'vitest';
import { createRequire } from 'node:module';

const url = process.env.INTEGRATION_DATABASE_URL;
const require = createRequire(import.meta.url);

const MINUTE = 60 * 1000;

describe.skipIf(!url)('the notification digest window (THO-1275)', () => {
  let prisma;
  let mail;
  let runNotificationDigest;
  let band;
  let digestCursor;
  let cursorBefore = null;
  let mailed;
  const RUN = `nd${Date.now()}`;
  const EMAIL = `${RUN}@example.test`;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    process.env.JWT_SECRET ||= 'integration-secret';
    prisma = require('../../prisma/client.js');
    mail = require('../../utils/mail.js');
    ({ runNotificationDigest } = require('../../utils/concertNotifyDigest.js'));

    band = await prisma.band.create({ data: { name: `${RUN} band` } });
    await prisma.user.create({ data: { id: `${RUN}-user`, email: EMAIL } });
    await prisma.notificationSubscription.create({ data: { user_id: `${RUN}-user`, band_id: band.id } });

    // The row the digest itself would read: the oldest one.
    digestCursor = await prisma.notificationDigestRun.findFirst({ orderBy: { id: 'asc' } });
    if (digestCursor) cursorBefore = digestCursor.last_run_at;
    else digestCursor = await prisma.notificationDigestRun.create({ data: { last_run_at: new Date() } });
  });

  // Before each test rather than once: mockReset clears the stub in between.
  beforeEach(async () => {
    // The last test's show would otherwise still be inside this one's window.
    await prisma.concertBandReference.deleteMany({ where: { band: band.id } });
    mailed = [];
    vi.spyOn(mail, 'sendDigestEmail').mockImplementation(async ({ to, items }) => {
      if (to === EMAIL) mailed.push(items.map((item) => item.venue));
      return { data: { id: 'stub' } };
    });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (cursorBefore) {
      await prisma.notificationDigestRun.update({ where: { id: digestCursor.id }, data: { last_run_at: cursorBefore } });
    } else {
      await prisma.notificationDigestRun.deleteMany({ where: { id: digestCursor.id } });
    }
    await prisma.concertBandReference.deleteMany({ where: { band: band.id } });
    await prisma.concert.deleteMany({ where: { venue: { startsWith: RUN } } });
    await prisma.user.deleteMany({ where: { id: `${RUN}-user` } });
    await prisma.band.deleteMany({ where: { id: band.id } });
    await prisma.$disconnect();
  });

  const setCursor = (at) => prisma.notificationDigestRun.update({ where: { id: digestCursor.id }, data: { last_run_at: at } });

  // A show and its link, stamped by the column default as /bulk leaves it.
  const saveShow = async (db, venue) => {
    const show = await db.concert.create({
      data: {
        country: 'SE', city: `${RUN} city`, venue: `${RUN} ${venue}`, on_sale: false,
        concert_date: new Date('2099-03-14T19:00:00Z'), created_at: new Date(),
      },
    });
    return db.concertBandReference.create({ data: { concert: show.id, band: band.id } });
  };

  it('sends the shows on the next run after one that failed to read them', async () => {
    const link = await saveShow(prisma, 'read error');
    const at = link.created_at.getTime();
    await setCursor(new Date(at - MINUTE));
    const read = vi.spyOn(prisma.concertBandReference, 'findMany').mockRejectedValueOnce(new Error('forced'));

    await expect(runNotificationDigest({ now: new Date(at + 5 * MINUTE) })).rejects.toThrow('forced');
    read.mockRestore();
    expect(mailed).toEqual([]);

    await runNotificationDigest({ now: new Date(at + 10 * MINUTE) });
    expect(mailed).toEqual([[`${RUN} read error`]]);
  }, 30_000);

  it('sends a show whose transaction was open during a run on the next one, once', async () => {
    let commit;
    const mayCommit = new Promise((resolve) => { commit = resolve; });
    let wrote;
    const written = new Promise((resolve) => { wrote = resolve; });
    const saving = prisma.$transaction(async (tx) => {
      wrote(await saveShow(tx, 'late commit'));
      await mayCommit;
    }, { timeout: 20_000 });
    // Raced, so a write that fails shows its own error instead of hanging here.
    const link = await Promise.race([written, saving.then(() => { throw new Error('committed too early'); })]);
    const at = link.created_at.getTime();
    // Far enough back that the first run has a settled stretch to claim.
    await setCursor(new Date(at - 10 * MINUTE));

    try {
      // Half a minute after the stamp, and the row is not visible yet.
      await runNotificationDigest({ now: new Date(at + MINUTE / 2) });
      expect(mailed).toEqual([]);
    } finally {
      commit();
      await saving;
    }

    await runNotificationDigest({ now: new Date(at + 10 * MINUTE) });
    expect(mailed).toEqual([[`${RUN} late commit`]]);
    await runNotificationDigest({ now: new Date(at + 20 * MINUTE) });
    expect(mailed).toHaveLength(1);
  }, 30_000);

  it('sends one digest when two runs start together', async () => {
    const link = await saveShow(prisma, 'two runs');
    const at = link.created_at.getTime();
    await setCursor(new Date(at - 1));
    const now = new Date(at + 5 * MINUTE);

    const results = await Promise.all([runNotificationDigest({ now }), runNotificationDigest({ now })]);

    expect(mailed).toEqual([[`${RUN} two runs`]]);
    expect(results.filter((result) => result.sent > 0)).toHaveLength(1);
  }, 30_000);
});
