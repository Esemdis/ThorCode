const cron = require("node-cron");
const { runNotificationDigest } = require("./concertNotifyDigest");
const { backfillSpotifyIds, warmBandImages } = require("./bandSpotifyMatch");
const { backfillSourceUrls } = require("./bandSourceUrlBackfill");
const { backfillSetlists } = require("./setlistBackfill");
const { sendWeeklyRecaps } = require("./weeklyRecap");
const { runTicketAlerts } = require("./ticketAlerts");
const prisma = require("../prisma/client");

// Default: once a day at 09:00 server time, after the 08:00 sync's inserts land (~08:07).
const NOTIFICATION_DIGEST_CRON = process.env.NOTIFICATION_DIGEST_CRON || "0 9 * * *";

// Matches new bands to Spotify artists and refreshes every band's photo url.
// Daily is the required cadence, not a preference: the cached urls expire just
// under 24 hours (Spotify's cap), and the overview never fetches them itself.
// 04:00 keeps it off the digest's hour; 200 is well above the number of bands
// added in a day while still bounding a first run on a fresh database.
const SPOTIFY_BACKFILL_CRON = process.env.SPOTIFY_BACKFILL_CRON || "0 4 * * *";
const SPOTIFY_BACKFILL_LIMIT = 200;

// Re-tries Songkick/Bandsintown discovery for bands still missing one or
// both. Off the Spotify backfill's hour and rate-limited to MusicBrainz's own
// 1 req/sec, so 100 is a conservative per-run cap rather than a coverage
// target — most runs, once the backlog is cleared, touch far fewer bands.
const SOURCE_URL_BACKFILL_CRON = process.env.SOURCE_URL_BACKFILL_CRON || "0 5 * * *";
const SOURCE_URL_BACKFILL_LIMIT = 100;

// Re-tries Setlist.fm enrichment for attended shows still missing a setlist.
// Off the other backfills' hour. The common case is a show marked attended
// while still upcoming (Going and Attended are the same table, split by
// date), so the one attempt at attend time runs before Setlist.fm has
// anything — this is what actually catches it up once the show has happened.
const SETLIST_BACKFILL_CRON = process.env.SETLIST_BACKFILL_CRON || "0 6 * * *";
const SETLIST_BACKFILL_LIMIT = 50;

// Last week's recap to the Discord of everyone who turned it on, Monday
// morning. Each owner's week ends on their own clock (see weeklyRecap.js), so
// the hour only has to fall after midnight on Monday in Europe.
const WEEKLY_RECAP_CRON = process.env.WEEKLY_RECAP_CRON || "0 9 * * 1";

// Followed shows' tickets: on sale, sold out, back. A show's state only moves
// when the scraper syncs, twice a day, so this mostly finds nothing. The pace
// is set by the reminder, which is due ten minutes before a sale opens on the
// follower's own clock: every five minutes puts it between five and ten
// minutes ahead, and a quarter of an hour could miss it entirely.
const TICKET_ALERT_CRON = process.env.TICKET_ALERT_CRON || "*/5 * * * *";

/**
 * Clean up expired email verification codes
 * Runs every hour
 */
async function cleanupExpiredEmailVerifications() {
  try {
    const deleted = await prisma.emailVerification.deleteMany({
      where: { expires_at: { lt: new Date() } },
    });
    if (deleted.count > 0) {
      console.log(`[cron] Cleaned up ${deleted.count} expired email verification code(s)`);
    }
  } catch (err) {
    console.error("[cron] Email verification cleanup failed:", err);
  }
}

/**
 * Delete forgotten-password links past their 30 minutes (THO-808). The reset
 * route refuses an expired one by itself; this only keeps dead token hashes
 * from sitting in the table.
 */
async function cleanupExpiredPasswordResets() {
  try {
    const deleted = await prisma.passwordReset.deleteMany({
      where: { expires_at: { lt: new Date() } },
    });
    if (deleted.count > 0) {
      console.log(`[cron] Cleaned up ${deleted.count} expired password reset link(s)`);
    }
  } catch (err) {
    console.error("[cron] Password reset cleanup failed:", err);
  }
}

/**
 * Delete media share links past their expiry, both kinds (THO-1101).
 *
 * Every read of either table already filters on `expires_at > now`, so an
 * expired row does nothing a user can see; this only keeps dead token hashes
 * from piling up, one per share ever made. Revoked links that have not expired
 * are left alone: they go when their expiry passes like any other. Each table
 * has its own try, so one that fails does not spare the other.
 */
async function cleanupExpiredShareLinks() {
  const now = new Date();
  for (const [model, what] of [
    ["mediaShareLink", "media share link"],
    ["mediaAlbumShareLink", "album share link"],
  ]) {
    try {
      const deleted = await prisma[model].deleteMany({ where: { expires_at: { lt: now } } });
      if (deleted.count > 0) {
        console.log(`[cron] Cleaned up ${deleted.count} expired ${what}(s)`);
      }
    } catch (err) {
      console.error(`[cron] Expired ${what} cleanup failed:`, err);
    }
  }
}

/**
 * Whether this process runs the scheduled jobs (THO-974).
 *
 * The dev and prd Doppler configs share one DATABASE_URL (see
 * docs/concert-media-runbook.md), so a `npm run dev` left running on a
 * workstation was a second copy of every job working on production rows: two
 * 09:00 digests, two Monday recaps, ticket alerts twice. So the jobs run only
 * in production, or where someone asked for them with RUN_CRON=1; RUN_CRON=0
 * turns them off anywhere. Exact strings on purpose: a near-miss must not
 * start them against the shared database.
 *
 * NODE_ENV alone is not trusted to mean production: the container starts
 * under `doppler run`, which overwrites variables that already exist, so a prd
 * config that set NODE_ENV to anything else would quietly stop every job. The
 * Dockerfile sets RUN_CRON=1 for that reason.
 */
function cronEnabled(env = process.env) {
  const nodeEnv = env.NODE_ENV ? env.NODE_ENV : "unset";
  if (env.RUN_CRON === "1") return { on: true, reason: "RUN_CRON=1" };
  if (env.RUN_CRON === "0") return { on: false, reason: `NODE_ENV=${nodeEnv}, RUN_CRON=0` };
  if (env.NODE_ENV === "production") return { on: true, reason: "NODE_ENV=production" };
  return { on: false, reason: `NODE_ENV=${nodeEnv}, RUN_CRON unset` };
}

// `env` and `schedule` are parameters so a test can start this without
// touching process.env or node-cron's own export; index.js passes nothing.
function startCronJobs({ env = process.env, schedule = (...args) => cron.schedule(...args) } = {}) {
  const { on, reason } = cronEnabled(env);
  if (!on) {
    console.log(`[cron] Scheduled jobs are off (${reason}). Set RUN_CRON=1 to run them in this process.`);
    return;
  }
  console.log(`[cron] Scheduled jobs are on (${reason}). Set RUN_CRON=0 to keep them off in this process.`);

  // Notification digest
  schedule(NOTIFICATION_DIGEST_CRON, async () => {
    try {
      const result = await runNotificationDigest();
      // Another process claimed this window first (THO-974): not a failure,
      // and nothing was sent or scanned here.
      if (result.skipped) {
        console.log("[cron] Notification digest: skipped, another process took this window.");
        return;
      }
      console.log(`[cron] Notification digest: sent to ${result.sent} user(s), ${result.failed ?? 0} failed, ${result.concerts} new concert(s) scanned.`);
    } catch (err) {
      console.error("[cron] Notification digest failed:", err);
    }
  });

  // Ticket alerts for followed shows
  schedule(TICKET_ALERT_CRON, async () => {
    try {
      const result = await runTicketAlerts();
      if (result.alerted || result.failed || result.quietFailed || result.writeFailed) {
        console.log(`[cron] Ticket alerts: told ${result.alerted} user(s), ${result.failed} failed, ${result.quietFailed} quiet move(s) not saved, ${result.writeFailed} told follow(s) not saved, ${result.follows} follow(s) read.`);
      }
    } catch (err) {
      console.error("[cron] Ticket alerts failed:", err);
    }
  }, { noOverlap: true });

  // Cleanup expired email verifications - runs every hour
  schedule("0 * * * *", cleanupExpiredEmailVerifications);
  schedule("0 * * * *", cleanupExpiredPasswordResets);
  schedule("0 * * * *", cleanupExpiredShareLinks);

  // Give newly added bands their Spotify artist id, so the band overview has a
  // photo before anyone has opened them. Silent when there is nothing to do —
  // once the queue is empty this is a single count query.
  schedule(SPOTIFY_BACKFILL_CRON, async () => {
    try {
      const { searched, matched, remaining } = await backfillSpotifyIds({ limit: SPOTIFY_BACKFILL_LIMIT });
      if (searched > 0) {
        console.log(`[cron] Spotify backfill: searched ${searched}, matched ${matched}, ${remaining} still unmatched.`);
      }

      // Warming runs after matching, in the same job, so a band added today has
      // both an id and a photo by morning. The band overview only reads the
      // cache, so this is the step that actually puts photos on the page.
      const { bands, withPhoto } = await warmBandImages();
      console.log(`[cron] Spotify images: warmed ${withPhoto} photo(s) for ${bands} matched band(s).`);
    } catch (err) {
      console.error("[cron] Spotify backfill failed:", err);
    }
  });

  // Give bands that MusicBrainz had nothing for another look. MB relationships
  // are added by volunteers, not the band, so a miss at creation time is not
  // permanent — this is what actually closes those gaps without an admin
  // manually clicking refresh on every band that came up empty.
  schedule(SOURCE_URL_BACKFILL_CRON, async () => {
    try {
      const { checked, updated } = await backfillSourceUrls({ limit: SOURCE_URL_BACKFILL_LIMIT });
      if (checked > 0) {
        console.log(`[cron] Source URL backfill: checked ${checked}, updated ${updated}.`);
      }
    } catch (err) {
      console.error("[cron] Source URL backfill failed:", err);
    }
  });

  schedule(WEEKLY_RECAP_CRON, async () => {
    try {
      const { sent, failed, quiet } = await sendWeeklyRecaps();
      console.log(`[cron] Weekly recap: posted ${sent}, ${failed} failed, ${quiet} with nothing new.`);
    } catch (err) {
      console.error("[cron] Weekly recap failed:", err);
    }
  });

  schedule(SETLIST_BACKFILL_CRON, async () => {
    try {
      const { checked, updated, failed } = await backfillSetlists({ limit: SETLIST_BACKFILL_LIMIT });
      if (checked > 0) {
        console.log(`[cron] Setlist backfill: checked ${checked}, updated ${updated}, ${failed} failed.`);
      }
    } catch (err) {
      console.error("[cron] Setlist backfill failed:", err);
    }
  });
}

module.exports = {
  startCronJobs, cronEnabled, cleanupExpiredPasswordResets, cleanupExpiredShareLinks,
};

