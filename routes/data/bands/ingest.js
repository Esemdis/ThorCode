/**
 * Concerts arriving from the scrapers.
 *
 * Split out of routes/data/bands.js, which had grown to 1571 lines and
 * twenty-six endpoints. bands.js now mounts this and its siblings in the
 * order they were declared in, so the routing surface is unchanged — see
 * the manifest test in bands.test.js.
 */
const express = require('express');
const router = express.Router();
const { validationResult, body } = require('express-validator');
const { checkDuplicateConcert, deduplicateByCoords, mergedFields, haversineKm, isFallbackName, sourcesOf, CANDIDATE_FIELDS } = require('../../../utils/concertDedup');
const { cleanLineupJson } = require('../../../utils/lineupNames');
const { loadBandMatcher } = require('../../../utils/bandLookup');
const auth = require('../../../auth/verifyJWT');
const roleCheck = require('../../../middlewares/roleCheck');
const prisma = require('../../../prisma/client');
const { Prisma } = require('@prisma/client');
const { storedCity } = require('../../../utils/cityMatch');
const { venueId } = require('../../../utils/venueMatch');
const { startOfTodayUtc } = require('../../../utils/startOfTodayUtc');
const { loadBulkCandidates } = require('../../../utils/bulkCandidates');
const { changesConcertWeather } = require('../../../utils/concertWeather');

const DAY_MS = 24 * 60 * 60 * 1000;
// Two positions further apart than this are two places, not one venue under
// two names. Bandsintown files a festival's acts under the grounds and under
// each stage, all at one spot.
const VENUE_MOVE_KM = 1;

// The advisory lock every /bulk transaction takes before it reads anything
// (THO-968). One key for all of them, not one per band: python-crohn syncs
// bands two at a time, and two bands sharing a bill would each hold their own
// lock and insert the same show side by side. Any other advisory lock in this
// codebase must use another number.
const BULK_INGEST_LOCK_KEY = 968_000_001;

/**
 * What changed about a show the scrapers already sent, when it has moved.
 *
 * A postponed or moved show keeps its event id, and used to keep its old date
 * and venue here for good: only prices, sale state and sold-out were updated,
 * and reconcile matches it by event id and looks no further.
 *
 * Only this path can be sure of a move. An event id is one listing, so another
 * date on it is that show moving, where the rules in utils/concertDedup.js
 * match two listings that may always have disagreed. A time filled in for the
 * same day is not a move and belongs to both paths — see adoptedTime there.
 *
 * Only a show still to come moves, and only to a date still to come: a night
 * already been to has photographs filed under its date and venue. A venue
 * changes only with a position more than VENUE_MOVE_KM from the stored one, so
 * a stage name at the same grounds is not a move, and a new name with no
 * position cannot be told from one.
 *
 * @returns {object} fields for concert.update, empty when nothing moved
 */
function movedFields(existing, incoming, now = new Date()) {
  const moved = {};
  const was = existing.concert_date ? new Date(existing.concert_date) : null;
  // A show listed without a start time sits at exactly 00:00 UTC on its day
  // and would read as over from the first minute of it, so postponing it on the
  // day it was to be played lost the new date (THO-1409). Only that instant is
  // let through: a start time that has passed, or an earlier day, still stays.
  const startOfToday = startOfTodayUtc(now).getTime();
  if (!was || (was <= now && was.getTime() !== startOfToday)) return moved;

  const next = incoming.concert_date ? new Date(incoming.concert_date) : null;
  if (next && !Number.isNaN(next.getTime())) {
    const day = (d) => Math.floor(d.getTime() / DAY_MS);
    if (next.getTime() >= startOfToday && day(next) !== day(was)) {
      moved.concert_date = next;
      // The source says how concert_date is read (Songkick stores a true
      // instant, Bandsintown the venue's wall clock with a Z), so a date taken
      // from a listing brings that listing's source and link with it. Left
      // behind, a postponed show whose row was marked by the other site was
      // read an hour or two off. Same rule as adoptedTime, which refuses
      // another day on purpose and so cannot be reused here. A listing naming
      // neither never clears what is stored.
      if (incoming.source && incoming.source !== existing.source) moved.source = incoming.source;
      if (incoming.url && incoming.url !== existing.url) moved.url = incoming.url;
    }
  }

  const venue = typeof incoming.venue === 'string' ? incoming.venue.trim() : '';
  const [lat, lng] = [parseFloat(incoming.latitude), parseFloat(incoming.longitude)];
  const [oldLat, oldLng] = [parseFloat(existing.latitude), parseFloat(existing.longitude)];
  if (venue && venue !== existing.venue && Number.isFinite(lat) && Number.isFinite(lng)
    && (!Number.isFinite(oldLat) || !Number.isFinite(oldLng) || haversineKm(oldLat, oldLng, lat, lng) > VENUE_MOVE_KM)) {
    Object.assign(moved, { venue, latitude: String(incoming.latitude), longitude: String(incoming.longitude) });
    // "Northlane @ Fållan" names the room it has left. Kept, it took in the next
    // band's "Opeth @ Fållan" as the same event (THO-1361).
    if (incoming.name && incoming.name !== existing.name && isFallbackName(existing.name)) moved.name = incoming.name;
  }
  return moved;
}

/**
 * The City row a show belongs under, made if there is none yet.
 *
 * @returns {Promise<{cityId: number|null, cityName: string}>} cityId is null
 *   when the listing does not say both city and country
 */
async function fileCity(tx, concert) {
  let cityId = null;
  let cityName = concert.city;
  if (concert.city && concert.country) {
    const coord = (v) => {
      const n = parseFloat(v);
      return Number.isFinite(n) ? n : null;
    };
    const latitude = coord(concert.latitude);
    const longitude = coord(concert.longitude);
    const hasCoords = latitude != null && longitude != null;

    // Another spelling of a place already stored nearby ("Wien" by
    // "Vienna") goes on that row, under its name: see utils/cityMatch.js.
    const match = await storedCity(tx, { name: concert.city, country: concert.country, latitude, longitude });
    if (match) cityName = match.name;

    const cityRecord = await tx.city.upsert({
      where: { name_country: { name: cityName, country: concert.country } },
      create: {
        name: cityName,
        country: concert.country,
        latitude: hasCoords ? latitude : null,
        longitude: hasCoords ? longitude : null,
        reachable: concert.reachable ?? null,
      },
      update: {
        // Never overwrite manually set flight_price. Coordinates are
        // backfilled below rather than here: what to write depends on
        // what the row already holds, which an upsert's update cannot
        // read.
        ...(concert.reachable && { reachable: concert.reachable }),
      },
      select: { id: true, latitude: true, longitude: true },
    });
    cityId = cityRecord.id;

    // Backfill only — which is what the update above always claimed to
    // do, while in fact writing whatever arrived. A city's stored point
    // moved to the venue of whichever show was scraped last, so two
    // rooms on opposite sides of a city kept dragging it between them,
    // and with it every distance and map pin drawn from the city rather
    // than the show. Written as a second statement, the way the
    // setlist.fm attendance route writes it.
    if (hasCoords && (cityRecord.latitude == null || cityRecord.longitude == null)) {
      await tx.city.update({ where: { id: cityId }, data: { latitude, longitude } });
    }
  }
  return { cityId, cityName };
}

// Bulk insert concerts with deduplication
router.post(
  '/bulk',
  auth,
  roleCheck(['ADMIN', 'SYSTEM']),
  body('concerts')
    .isArray({ min: 1 })
    .withMessage('concerts must be a non-empty array'),
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
      }
      
      const { concerts } = req.body;
      // Only the scheduled sync announces what it inserts. A manual full sync
      // or a single band's sync stays quiet, and must not leave its shows
      // flagged for the next scheduled one to announce instead.
      const notify = req.body.notify === true;

      const deduplicatedConcerts = deduplicateByCoords(concerts);

      const result = await prisma.$transaction(async (tx) => {
        // First, before the band snapshot and the candidate read (THO-968).
        // Two overlapping /bulk calls each checked for duplicates before the
        // other had committed, so both inserted the same show: adding a band
        // starts its sync while the scheduled one may be running. The second
        // now waits for the first to commit or roll back, which releases the
        // lock, and then reads what the first wrote. It waits rather than being
        // turned away, but no longer than lock_timeout, kept under the 60 s
        // transaction limit below so a stuck wait ends in this transaction's
        // own error and a 500, as a timeout already did. SET LOCAL ends with
        // the transaction. $executeRaw because pg_advisory_xact_lock returns
        // void, which $queryRaw cannot deserialize.
        await tx.$executeRaw`SET LOCAL lock_timeout = '45s'`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${BULK_INGEST_LOCK_KEY}::bigint)`;

        const insertedConcerts = [];
        const updatedConcerts = [];
        const duplicateConcerts = [];
        const newlySoldOut = [];
        const errors = [];

        // Every band once, keyed by canonical name, so a lineup entry is matched
        // the same way here as in enrich-lineup. The exact match this replaces
        // linked "Architects" but not "Architects (UK)", so which path a bill
        // arrived by decided whether the band ended up on it. /bulk creates no
        // bands, so one snapshot holds for the whole request.
        // Oldest first: where production holds two rows for one canonical name,
        // the first-seen one below must always be the same one.
        // The same snapshot resolves each show's band_id and ticketmaster_id,
        // which were one findUnique or findFirst per band per show (THO-968).
        const matcher = await loadBandMatcher(tx, { ticketmaster_id: true });
        const bandsById = new Map();
        const bandsByTicketmaster = new Map();
        for (const band of matcher.bands) {
          bandsById.set(band.id, band);
          if (band.ticketmaster_id) bandsByTicketmaster.set(band.ticketmaster_id, band);
        }
        const lineupBandIds = (json) => {
          try {
            const names = JSON.parse(json);
            if (!Array.isArray(names)) return [];
            return [...new Set(
              names.map((n) => matcher.match(n)?.id).filter((id) => id !== undefined),
            )];
          } catch {
            return [];
          }
        };

        // Every stored row any show below could be a duplicate of, read once
        // (THO-968): see utils/bulkCandidates.js. Only shows that pass the
        // loop's own checks reach the duplicate check, so only their windows
        // are read.
        const candidates = await loadBulkCandidates(
          tx,
          deduplicatedConcerts.filter((c) => c.country && c.venue && c.city && Array.isArray(c.bands) && c.bands.length > 0),
          { bandName: (id) => bandsById.get(id)?.name ?? null },
        );

        // One concert's worth of work. Returns what happened to it rather than
        // recording it, so the loop below can record it only once the concert's
        // savepoint has been released — a result pushed before a later
        // statement failed would report a row that was rolled back. Its writes
        // to the candidate rows go to `stage` for the same reason.
        const ingestOne = async (concert, i, stage) => {
          // Scraped lineup names carry follower counts and profile suffixes
          // that stop them matching band.name. Clean once here so the two
          // auto-link lookups below and the row we store all see the same
          // names.
          const metadata = cleanLineupJson(concert.metadata);

          // Check for duplicates by event_id if provided
          if (concert.event_id) {
            const existingByEventId = await tx.concert.findUnique({
              where: { event_id: concert.event_id },
              include: { _count: { select: { bands: true } } },
            });

            if (existingByEventId) {
              // Resolve bands by band_id or ticketmaster_id
              const dbBands = concert.bands.map((b) => {
                if (b.band_id) return bandsById.get(b.band_id) ?? null;
                if (b.ticketmaster_id) return bandsByTicketmaster.get(b.ticketmaster_id) ?? null;
                return null;
              });
              // Deduplicated: the same band can arrive twice — once by id, once
              // by Ticketmaster id — and a repeated (concert, band) pair is a
              // unique violation that used to abort the whole transaction.
              const validIds = [...new Set(dbBands.filter(Boolean).map((b) => b.id))];

              // Also auto-link any bands from the metadata lineup
              const validSet = new Set(validIds);
              for (const id of lineupBandIds(metadata)) {
                if (!validSet.has(id)) { validSet.add(id); validIds.push(id); }
              }

              const existingRefs = await tx.concertBandReference.findMany({
                where: { concert: existingByEventId.id, band: { in: validIds } },
                select: { band: true },
              });
              const linked = new Set(existingRefs.map((r) => r.band));
              const toLink = validIds.filter((id) => !linked.has(id));

              // The name, the ticket fields, the bill and the prices through
              // the same merge the duplicate path uses, so a show already
              // stored is updated the same way however it was recognised.
              // Written straight off the scrape, as they were here, a source
              // that marks every listing in stock by default cleared the sale
              // day another source had found and said the show was selling —
              // an "on sale now" to every follower, days before the sale opens.
              const moved = movedFields(existingByEventId, concert);
              const concertFieldUpdate = {
                ...mergedFields(existingByEventId, concert),
                ...moved,
              };

              // A show at a new position may be in another city, which its card
              // and the city watches go by.
              if (moved.venue && concert.city && concert.country) {
                const { cityId, cityName } = await fileCity(tx, concert);
                if (cityId !== existingByEventId.city_id) {
                  const place = {
                    city: cityName, country: concert.country, city_id: cityId,
                    // As an insert writes it: the old city's answer says nothing about this one.
                    reachable: concert.reachable ?? null,
                  };
                  Object.assign(moved, place);
                  Object.assign(concertFieldUpdate, place);
                }
              }

              // Weather fetched for the old day or place is wrong for this one.
              if (changesConcertWeather(existingByEventId, concertFieldUpdate)) {
                concertFieldUpdate.weather = Prisma.DbNull;
              }

              // A moved show, or one stored with no venue name, is at another Venue now.
              if (concertFieldUpdate.venue) {
                concertFieldUpdate.venue_id = await venueId(tx, {
                  name: concertFieldUpdate.venue, cityId: concertFieldUpdate.city_id ?? existingByEventId.city_id,
                  latitude: concert.latitude, longitude: concert.longitude,
                });
              }

              const betterName = concertFieldUpdate.name ?? null;
              const becameSoldOut = concertFieldUpdate.sold_out === true;

              // An act joining a show already stored is news the way a new
              // show is: a festival's second act arrives exactly like this.
              const owesNotice = notify && toLink.length > 0;
              if (owesNotice && !existingByEventId.notify_pending) concertFieldUpdate.notify_pending = true;
              const notifyPending = existingByEventId.notify_pending || owesNotice;

              if (toLink.length > 0 || Object.keys(concertFieldUpdate).length > 0) {
                await Promise.all([
                  toLink.length > 0 && tx.concertBandReference.createMany({
                    data: toLink.map((band) => ({ concert: existingByEventId.id, band, notify_pending: notify })),
                    skipDuplicates: true,
                  }),
                  Object.keys(concertFieldUpdate).length > 0 && tx.concert.update({
                    where: { id: existingByEventId.id },
                    data: concertFieldUpdate,
                  }),
                ].filter(Boolean));

                // Mirrored into the candidates, which a later show in this
                // batch is checked against. A row the read did not load but
                // which has just moved into its windows is read back whole,
                // bill and all, since a later show's own read would have
                // found it there.
                if (candidates.has(existingByEventId.id)) {
                  stage.merge(existingByEventId.id, concertFieldUpdate);
                  stage.link(existingByEventId.id, toLink);
                } else if (concertFieldUpdate.concert_date && candidates.covers(concertFieldUpdate.concert_date)) {
                  const row = await tx.concert.findUnique({ where: { id: existingByEventId.id }, select: CANDIDATE_FIELDS });
                  if (row) stage.add(row);
                }
                return {
                  updated: {
                    index: i,
                    concertId: existingByEventId.id,
                    event_id: concert.event_id,
                    bandsAdded: toLink.length,
                    name: betterName || existingByEventId.name,
                    bandCount: existingByEventId._count.bands + toLink.length,
                    ...(Object.keys(moved).length && { moved: Object.keys(moved) }),
                    // Owed a notification, for an act just added or one that
                    // did not go out before: the scraper sends it.
                    ...(notifyPending && { notifyPending: true }),
                  },
                  soldOut: becameSoldOut ? {
                    concertId: existingByEventId.id,
                    name: betterName || existingByEventId.name,
                    city: concertFieldUpdate.city ?? existingByEventId.city,
                    country: concertFieldUpdate.country ?? existingByEventId.country,
                    concert_date: existingByEventId.concert_date,
                  } : null,
                };
              }
              return {
                duplicate: {
                  index: i,
                  reason: 'event_id already exists',
                  concertId: existingByEventId.id,
                  event_id: concert.event_id,
                  name: existingByEventId.name,
                  bandCount: existingByEventId._count.bands,
                  ...(existingByEventId.notify_pending && { notifyPending: true }),
                },
              };
            }
          }

          // Resolve all bands in parallel
          if (concert.bands.some((b) => !b.ticketmaster_id && !b.band_id)) {
            throw new Error(`Invalid band data at index ${i}: ticketmaster_id or band_id required`);
          }
          const dbBands = concert.bands.map((b) => (b.band_id
            ? bandsById.get(b.band_id)
            : bandsByTicketmaster.get(b.ticketmaster_id)) ?? null);
          // Deduplicated for the same reason as above: one band listed twice is
          // one link, not a unique violation.
          const resolved = [...new Map(dbBands.filter(Boolean).map((b) => [b.id, b])).values()];
          const bandIds = resolved.map((b) => b.id);
          const bandNames = resolved.map((b) => b.name);

          const { isDuplicate, existingConcert, linked, merged, upgraded } = await checkDuplicateConcert({
            concert, bandIds, bandNames, lineupIds: lineupBandIds(metadata), tx, notify, candidates: candidates.forShow(concert),
          });
          // Every write the check made, mirrored for the shows after this one.
          // The festival flags are written whether or not this was a duplicate.
          stage.markFestival(upgraded);
          if (isDuplicate) {
            stage.merge(existingConcert.id, merged);
            stage.link(existingConcert.id, linked);
            if (notify && linked.length > 0) stage.merge(existingConcert.id, { notify_pending: true });
          }

          if (isDuplicate) {
            return {
              // A festival is matched by its name rather than by an event id,
              // so this is the path a festival selling out comes in on, and
              // the feeds were told about it only on the other one.
              soldOut: merged.sold_out === true ? {
                concertId: existingConcert.id,
                name: existingConcert.name,
                city: existingConcert.city,
                country: existingConcert.country,
                concert_date: existingConcert.concert_date,
              } : null,
              duplicate: {
                index: i,
                reason: concert.festival ? 'festival duplicate (merged bands)' : 'duplicate concert_date + venue + band combination',
                concertId: existingConcert.id,
                event_id: existingConcert.event_id || '',
                // The stored row keeps the event id of whichever scrape made it,
                // so this is how the scraper finds which of its own concerts
                // this one is.
                incoming_event_id: concert.event_id || null,
                name: existingConcert.name,
                bandCount: existingConcert.bands.length,
                ...((existingConcert.notify_pending || (notify && linked.length > 0)) && { notifyPending: true }),
              },
            };
          }

          // Find or create city record
          const { cityId, cityName } = await fileCity(tx, concert);

          const newConcert = await tx.concert.create({
            data: {
              country: concert.country,
              venue: concert.venue,
              city: cityName,
              concert_date: concert.concert_date ? new Date(concert.concert_date) : null,
              on_sale: concert.on_sale ?? false,
              event_id: concert.event_id || null,
              latitude: concert.latitude || null,
              longitude: concert.longitude || null,
              metadata,
              name: concert.name || null,
              ticket_sale_start: concert.ticket_sale_start ? new Date(concert.ticket_sale_start) : null,
              url: concert.url || null,
              festival: concert.festival || false,
              source: concert.source ?? null,
              // Every source folded into this entry by deduplicateByCoords.
              sources: sourcesOf(concert),
              price_min: concert.price_min ?? null,
              price_max: concert.price_max ?? null,
              price_currency: concert.price_currency ?? null,
              sold_out: concert.sold_out ?? false,
              reachable: concert.reachable ?? null,
              notify_pending: notify,
              city_id: cityId,
              venue_id: await venueId(tx, { name: concert.venue, cityId, latitude: concert.latitude, longitude: concert.longitude }),
              created_at: new Date(),
            },
          });

          await tx.concertBandReference.createMany({
            data: bandIds.map((band) => ({ concert: newConcert.id, band, notify_pending: notify })),
            skipDuplicates: true,
          });

          // Auto-link any other bands in the lineup (metadata) that exist in the DB
          const linkedSet = new Set(bandIds);
          const extraIds = lineupBandIds(metadata).filter((id) => !linkedSet.has(id));
          if (extraIds.length > 0) {
            await tx.concertBandReference.createMany({
              data: extraIds.map((band) => ({ concert: newConcert.id, band, notify_pending: notify })),
              skipDuplicates: true,
            });
          }

          // A later show in this batch is checked against this one, as its own
          // read used to find it.
          stage.add(newConcert, [...bandIds, ...extraIds]);

          return {
            inserted: {
              index: i,
              concertId: newConcert.id,
              event_id: newConcert.event_id,
              source: newConcert.source,
              name: newConcert.name,
              venue: newConcert.venue,
              city: newConcert.city,
              date: newConcert.concert_date,
              bandCount: bandIds.length,
            },
          };
        };

        // Must be sequential: each show's writes change what the next one is
        // checked against, now in `candidates` rather than in a read per show.
        for (const [i, concert] of deduplicatedConcerts.entries()) {
          if (!concert.country || !concert.venue || !concert.city) {
            errors.push({ index: i, message: 'Concert must have country, venue, and city fields' });
            continue;
          }
          if (!Array.isArray(concert.bands) || concert.bands.length === 0) {
            errors.push({ index: i, message: 'Concert must have at least one band' });
            continue;
          }

          // A savepoint per concert, because one failing statement does not fail
          // alone: Postgres aborts the whole transaction, every later statement
          // is refused, and the COMMIT at the end quietly becomes a ROLLBACK.
          // Catching the error and carrying on — which is what this loop is for,
          // so one bad row does not cost the scraper the batch — used to answer
          // "inserted N" for a batch in which nothing at all was saved. Rolling
          // back to the savepoint discards just this concert's work and leaves
          // the transaction usable for the rest. It is released either way:
          // ROLLBACK TO keeps the savepoint, and a batch with many bad rows
          // would otherwise stack one open subtransaction per failure.
          await tx.$executeRaw`SAVEPOINT bulk_concert`;
          const stage = candidates.stage();
          let outcome;
          try {
            outcome = await ingestOne(concert, i, stage);
            await tx.$executeRaw`RELEASE SAVEPOINT bulk_concert`;
          } catch (error) {
            await tx.$executeRaw`ROLLBACK TO SAVEPOINT bulk_concert`;
            await tx.$executeRaw`RELEASE SAVEPOINT bulk_concert`;
            errors.push({ index: i, message: error.message });
            continue;
          }
          // Only now that its rows are kept: a show rolled back above leaves
          // its staged writes behind with it.
          candidates.commit(stage);

          if (outcome.inserted) insertedConcerts.push(outcome.inserted);
          if (outcome.updated) updatedConcerts.push(outcome.updated);
          if (outcome.soldOut) newlySoldOut.push(outcome.soldOut);
          if (outcome.duplicate) duplicateConcerts.push(outcome.duplicate);
        }

        return {
          inserted: insertedConcerts.length,
          updated: updatedConcerts.length,
          duplicates: duplicateConcerts.length,
          errors: errors.length,
          newlySoldOut,
          details: {
            insertedConcerts,
            updatedConcerts,
            duplicateConcerts,
            errors,
          },
        };
        // The email digest's SETTLE_MS (utils/concertNotifyDigest.js) must stay above this.
      }, { timeout: 60000 });

      res.status(200).json(result);
    } catch (error) {
      console.error('Error bulk inserting concerts:', error);
      res.status(500).json({ error: 'Internal server error', details: error.message });
    }
  },
);

module.exports = router;
