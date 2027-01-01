/**
 * Jobs the cron and the admin screen kick off.
 *
 * Split out of routes/data/bands.js, which had grown to 1571 lines and
 * twenty-six endpoints. bands.js now mounts this and its siblings in the
 * order they were declared in, so the routing surface is unchanged — see
 * the manifest test in bands.test.js.
 */
const express = require('express');
const router = express.Router();
const { body } = require('express-validator');
const { pythonServicePost, pythonServiceFailure } = require('../../../utils/pythonService');
const { error: sendError } = require('../../../utils/apiResponse');
const { backfillSpotifyIds, warmBandImages } = require('../../../utils/bandSpotifyMatch');
const auth = require('../../../auth/verifyJWT');
const roleCheck = require('../../../middlewares/roleCheck');
const prisma = require('../../../prisma/client');
const { Prisma } = require('@prisma/client');
const { detachAttendances, withDetach } = require('../../../utils/mediaDetach');
const { parseConcertEdit, retitleForVenue } = require('../../../utils/concertEdit');
const { venueId } = require('../../../utils/venueMatch');
const { changesConcertWeather } = require('../../../utils/concertWeather');

/**
 * Match unsearched bands to Spotify artists, so the overview has photos before
 * anyone has opened each band individually.
 *
 * The manual door to the same backfill the daily cron runs; useful after
 * clearing `spotify_checked_at` on a band that was matched wrongly. Capped per
 * run, and resumable — hitting the cap just means running it again.
 */
router.post('/bands/sync-spotify-ids', auth, roleCheck(['ADMIN']), async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
    res.json({ status: 'success', ...(await backfillSpotifyIds({ limit })) });
  } catch (error) {
    console.error('Error backfilling Spotify artist ids:', error.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * Put photos on the artist overview now, rather than waiting for the cron.
 *
 * The same two steps the nightly job runs, in the same order and for the same
 * reason: a band with no `spotify_id` can never resolve a photo, so matching
 * has to happen before warming or the bands you actually notice missing are
 * the ones warming skips.
 *
 * Warming is the step that matters. The overview reads the image cache and
 * never fetches — see resolveArtistImages' `cacheOnly` — so before this
 * existed a cold cache meant monograms until the nightly job came round, with
 * no way to hurry it.
 *
 * Photos cannot be synced once and left. Spotify's terms cap image caching at
 * 24 hours and the CDN urls rotate, so this refreshes entries that are about to
 * expire; it does not make them permanent.
 *
 * Matching is capped per run and resumable, so hitting the cap just means
 * running it again. Warming always covers every matched band.
 */
router.post('/bands/sync-photos', auth, roleCheck(['ADMIN']), async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
    const { searched, matched, remaining } = await backfillSpotifyIds({ limit });
    const { bands, withPhoto } = await warmBandImages();
    res.json({ status: 'success', searched, matched, remaining, bands, withPhoto });
  } catch (error) {
    console.error('Error syncing artist photos:', error.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/bands/sync-all', auth, roleCheck(['ADMIN']), async (_req, res) => {
  try {
    const syncResponse = await pythonServicePost(`/trigger`);
    res.status(200).json({ status: 'success', ...syncResponse.data });
  } catch (err) {
    console.error('Error triggering full sync:', err.message);
    const { status, message } = pythonServiceFailure(err);
    sendError(res, status, message);
  }
});

// POST /sync-weather — proxy to Python weather sync (ADMIN only)
router.post('/sync-weather', auth, roleCheck(['ADMIN']), async (_req, res) => {
  try {
    await pythonServicePost(`/sync-weather`, {}, { timeout: 300000 });
    res.status(200).json({ status: 'success' });
  } catch (err) {
    console.error('Error triggering weather sync:', err.message);
    const { status, message } = pythonServiceFailure(err);
    sendError(res, status, message);
  }
});

// POST /bands/sync-setlists — proxy to Python setlist sync (ADMIN only)
router.post('/bands/sync-setlists', auth, roleCheck(['ADMIN']), async (_req, res) => {
  try {
    await pythonServicePost(`/sync-setlists`, {}, { timeout: 300000 });
    res.status(200).json({ status: 'success' });
  } catch (err) {
    console.error('Error triggering setlist sync:', err.message);
    const { status, message } = pythonServiceFailure(err);
    sendError(res, status, message);
  }
});

// GET /bandsintown/enrich-pending — future BIT concerts with numeric event IDs that can be enriched
router.get('/bandsintown/enrich-pending', auth, roleCheck(['ADMIN', 'SYSTEM']), async (_req, res) => {
  try {
    const concerts = await prisma.concert.findMany({
      where: {
        source: 'bandsintown',
        concert_date: { gte: new Date() },
        event_id: { startsWith: 'bit_' },
      },
      select: { id: true, event_id: true },
    });
    // Only numeric IDs — hashed JSON-LD IDs can't be used to reconstruct the event URL
    const pending = concerts.filter((c) => /^bit_\d+$/.test(c.event_id));
    res.json(pending);
  } catch (error) {
    console.error('[enrich-pending] Error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /weather-pending — future concerts with coordinates but no weather data yet (SYSTEM only)
router.get('/weather-pending', auth, roleCheck(['SYSTEM']), async (_req, res) => {
  try {
    const in16Days = new Date(Date.now() + 16 * 24 * 60 * 60 * 1000);
    const concerts = await prisma.concert.findMany({
      where: {
        concert_date: { gte: new Date() },
        latitude: { not: null },
        longitude: { not: null },
        OR: [
          { weather: { equals: Prisma.DbNull } },
          { concert_date: { lte: in16Days } },
        ],
      },
      select: { id: true, latitude: true, longitude: true, concert_date: true },
    });
    res.json(concerts);
  } catch (error) {
    console.error('[weather-pending] Error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /bands/setlist-pending — bands with no setlist or stale setlist (> 2.5 days)
// ?force=true returns all bands regardless of when they were last updated (SYSTEM only)
router.get('/bands/setlist-pending', auth, roleCheck(['SYSTEM']), async (req, res) => {
  try {
    const force = req.query.force === 'true';
    // Shorter than the every-third-day run on purpose: python-crohn stores
    // everything in one PATCH at the end of a run, so at 3 days the rows were
    // minutes too young at the next run and every second run skipped them.
    const staleBefore = new Date(Date.now() - 2.5 * 24 * 60 * 60 * 1000);
    const where = force ? {} : {
      OR: [
        { setlist: { equals: Prisma.DbNull } },
        { setlist_updated_at: { lt: staleBefore } },
      ],
    };
    const bands = await prisma.band.findMany({
      where,
      select: { id: true, name: true, MBID: true },
    });
    res.json(bands);
  } catch (error) {
    console.error('[setlist-pending] Error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PATCH /bands/setlists/bulk — store fetched setlists for multiple bands (SYSTEM only)
router.patch('/bands/setlists/bulk', auth, roleCheck(['SYSTEM']), async (req, res) => {
  const updates = req.body; // [{ id, setlist }]
  if (!Array.isArray(updates) || updates.length === 0) {
    return res.status(400).json({ error: 'Expected non-empty array of { id, setlist }' });
  }
  if (!updates.every((u) => u && Number.isInteger(u.id))) {
    return res.status(400).json({ error: 'Every entry needs an integer id' });
  }

  // Chunked transactions rather than one Promise.all over the whole payload,
  // for the reasons PATCH /weather/bulk gives. updateMany, so a band deleted
  // since the sync read it is skipped rather than failing everything after it.
  const now = new Date();
  let updated = 0;
  try {
    for (let i = 0; i < updates.length; i += 25) {
      const chunk = updates.slice(i, i + 25);
      // A null setlist (python-crohn's "setlist.fm has nothing") is stored as
      // SQL NULL. A plain null into this Json? column is stored as the JSON
      // value null, which the `equals: Prisma.DbNull` checks (setlist-pending,
      // the health panel) do not see as "no setlist" (THO-1096).
      await prisma.$transaction(chunk.map(({ id, setlist }) =>
        prisma.band.updateMany({
          where: { id },
          data: { setlist: setlist === null ? Prisma.DbNull : setlist, setlist_updated_at: now },
        })));
      updated += chunk.length;
    }
    res.json({ ok: true, updated });
  } catch (error) {
    console.error(`[setlists/bulk] Error after ${updated}/${updates.length}:`, error);
    res.status(500).json({ error: 'Internal server error', updated });
  }
});

// DELETE /concerts/:concertId — hard-delete a single concert and all its band references
router.delete('/concerts/:concertId', auth, roleCheck(['ADMIN']), async (req, res) => {
  const concertId = parseInt(req.params.concertId, 10);
  if (Number.isNaN(concertId)) return res.status(400).json({ error: 'Invalid concert id' });

  const concert = await prisma.concert.findUnique({ where: { id: concertId } });
  if (!concert) return res.status(404).json({ error: 'Concert not found' });

  // Detach and delete now share one interactive transaction rather than
  // running detach ahead of an array-form $transaction. The array form has no
  // tx to detach through, but doing the detach on the global client first was
  // worse than doing nothing: if the deleteMany/delete batch then failed, the
  // show folders were already moved and the ConcertMedia rows already
  // committed-deleted, while the concert and its attendances survived the
  // rollback — and the rebuild script deliberately skips _detached, so nothing
  // would have noticed or repaired it. Detaching inside the transaction means
  // a failed delete rolls the row deletion back too; only the folder rename
  // (which cannot be transactional) stays done, which is the recoverable
  // direction — files misplaced, rows intact.
  //
  // 30s, not the 5s default: the work inside includes a folder rename per
  // attendee's worth of media on an SMB-mounted share.
  // withDetach, not $transaction: the folder renames inside are the one part
  // of this that Postgres cannot roll back. A failure after the detach
  // restored the media rows and left their folders in _detached — every
  // rel_path pointing at nothing, and no drift reported, because the rebuild
  // skips _detached by design.
  await withDetach(prisma, async (tx, moved, removedShas) => {
    const doomed = await tx.concertAttendance.findMany({
      where: { concert_id: concertId },
      select: { id: true },
    });
    await detachAttendances(tx, doomed.map((a) => a.id), { moved, removedShas });
    await tx.concertBandReference.deleteMany({ where: { concert: concertId } });
    await tx.concertAttendance.deleteMany({ where: { concert_id: concertId } });
    await tx.concert.delete({ where: { id: concertId } });
  }, { timeout: 30000 });

  res.json({ deleted: concertId });
});

// The fields the admin screen needs back to move a pin and redraw a card.
const EDITED_CONCERT_SELECT = {
  id: true, concert_date: true, venue: true, venue_id: true, city: true, latitude: true, longitude: true,
};

/**
 * PATCH /concerts/:concertId — an admin fixes a show's date, venue or position
 * by hand (THO-998), where a wrong one could only be deleted and re-scraped.
 *
 * - Position: moves this show, its Venue row and every other show filed under
 *   the same Venue, because one building is one position (venueMatch.js). The
 *   ids of the other shows come back in `moved_ids` so the map can move their
 *   pins too.
 * - Venue: points this show at the Venue the new name names in its city (found
 *   or made, with no position of its own), and leaves the old Venue row as it
 *   was. A wrong venue on one show is a different building, not a misspelling,
 *   so the shared row is never renamed. The show keeps its pin unless the same
 *   request sends a position.
 * - Date: any show, past ones too. Shared albums are grouped by date and city
 *   (utils/mediaAlbumShare.js), so moving a past show's date can regroup one.
 *
 * Not locked in: a re-sync can write the source's date or venue back over an
 * edit to a show still to come (movedFields in ingest.js). A past show's stays.
 */
router.patch('/concerts/:concertId', auth, roleCheck(['ADMIN']), async (req, res) => {
  const concertId = parseInt(req.params.concertId, 10);
  if (Number.isNaN(concertId)) return res.status(400).json({ error: 'Invalid concert id' });

  try {
    const concert = await prisma.concert.findUnique({ where: { id: concertId } });
    if (!concert) return res.status(404).json({ error: 'Concert not found' });

    const edit = parseConcertEdit(req.body, concert);
    if (edit.error) return res.status(400).json({ error: edit.error });

    const { updated, movedIds } = await prisma.$transaction(async (tx) => {
      // Read again inside: another admin may have moved the show to another
      // Venue since the first read, and the position goes to the Venue it is at.
      const current = await tx.concert.findUnique({ where: { id: concertId }, select: { city_id: true, venue_id: true, name: true, venue: true, city: true } });
      if (!current) return { updated: null, movedIds: [] };
      const data = { ...edit.changes };
      if (edit.changes.venue !== undefined) {
        data.venue_id = await venueId(tx, { name: edit.changes.venue, cityId: current.city_id });
        const title = retitleForVenue(current, edit.changes.venue);
        if (title) data.name = title;
      }
      const venueNow = data.venue_id !== undefined ? data.venue_id : current.venue_id;

      let moved = [];
      if (edit.position) {
        const { latitude, longitude } = edit.position;
        // Concert.latitude/longitude are strings, Venue's are floats.
        Object.assign(data, { latitude: String(latitude), longitude: String(longitude) });
        if (venueNow != null) {
          const others = await tx.concert.findMany({
            where: { venue_id: venueNow, id: { not: concertId } },
            select: { id: true, latitude: true, longitude: true },
          });
          moved = others.map((o) => o.id);
          await tx.venue.update({ where: { id: venueNow }, data: { latitude, longitude } });
          if (moved.length) {
            await tx.concert.updateMany({
              where: { id: { in: moved } },
              data: { latitude: data.latitude, longitude: data.longitude },
            });
          }
          // Only the shows whose pin actually moves: the others' weather is for this place.
          const wrongWeather = others.filter((o) => changesConcertWeather(o, data)).map((o) => o.id);
          if (wrongWeather.length) {
            await tx.concert.updateMany({ where: { id: { in: wrongWeather } }, data: { weather: Prisma.DbNull } });
          }
        }
      }
      if (changesConcertWeather(concert, data)) data.weather = Prisma.DbNull;
      const row = await tx.concert.update({ where: { id: concertId }, data, select: EDITED_CONCERT_SELECT });
      return { updated: row, movedIds: moved };
    });

    if (!updated) return res.status(404).json({ error: 'Concert not found' });
    res.json({ concert: updated, moved_ids: movedIds });
  } catch (error) {
    console.error(`Error editing concert ${concertId}:`, error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
