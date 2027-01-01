/**
 * What an admin may change on one show by hand (THO-998): its date, its venue
 * and where its pin sits. Read off the PATCH body here so the route only has to
 * apply the result, and so the rules can be tested without a database.
 *
 * A manual edit is not locked in. A re-sync can write the source's date or
 * venue over it for a show still to come (movedFields in routes/data/bands/
 * ingest.js); a past show's edit always sticks.
 */

const { titledForRoom } = require('./concertDedup');

const VENUE_MAX_LENGTH = 200;
const DAY_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** A finite number from a number or a numeric string, else null. */
const finite = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
};

/**
 * The date to store for `value`.
 *
 * A day on its own (`2026-08-14`) moves the show to that day and keeps the time
 * of day it already has, so a show listed at 19:30 is not silently reset to
 * midnight. A full timestamp is stored as sent.
 *
 * @returns {Date|null} null when `value` is not a real date
 */
function parseConcertDate(value, existingDate = null) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (DAY_ONLY.test(text)) {
    const day = new Date(`${text}T00:00:00.000Z`);
    // new Date rolls 2026-02-31 over to March; read it back to refuse it.
    if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== text) return null;
    const was = existingDate ? new Date(existingDate) : null;
    if (!was || Number.isNaN(was.getTime())) return day;
    return new Date(`${text}T${was.toISOString().slice(11)}`);
  }
  if (!/^\d{4}-\d{2}-\d{2}T/.test(text)) return null;
  const at = new Date(text);
  return Number.isNaN(at.getTime()) ? null : at;
}

/**
 * The title a show should carry once its venue is corrected (THO-1407).
 *
 * "Northlane @ Fållan" names the room it has left. Kept, the dedup no longer
 * reads the title as naming the row's venue, and the next band's
 * "Opeth @ Fållan" a few days later was merged into this show and never stored
 * (the same trap as THO-1361, which the sync's own moves close in movedFields).
 * Only a fallback title that named the old venue is rewritten; a real event
 * name stays whatever the room.
 *
 * @param {{name?: string|null, venue?: string|null, city?: string|null}} stored the show before the edit
 * @param {string} newVenue
 * @returns {string|null} the new title, or null to leave the name alone
 */
function retitleForVenue(stored, newVenue) {
  if (!stored || !newVenue || newVenue === stored.venue || !titledForRoom(stored)) return null;
  const name = stored.name;
  const at = name.includes(' @ ') ? name.indexOf(' @ ') + 3 : name.toLowerCase().indexOf(' at ') + 4;
  return `${name.slice(0, at)}${newVenue}`;
}

/**
 * Reads a PATCH /data/concerts/concerts/:id body.
 *
 * @param {object} body
 * @param {{concert_date: Date|string|null}} existing the stored show
 * @returns {{error: string} | {changes: {concert_date?: Date, venue?: string},
 *   position: {latitude: number, longitude: number}|null}}
 */
function parseConcertEdit(body, existing) {
  const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const changes = {};
  let position = null;

  if (input.concert_date !== undefined) {
    const date = parseConcertDate(input.concert_date, existing?.concert_date);
    if (!date) return { error: 'concert_date must be a date (YYYY-MM-DD) or an ISO timestamp' };
    changes.concert_date = date;
  }

  if (input.venue !== undefined) {
    const venue = typeof input.venue === 'string' ? input.venue.trim() : '';
    if (!venue) return { error: 'venue must be a non-empty string' };
    if (venue.length > VENUE_MAX_LENGTH) return { error: `venue is longer than ${VENUE_MAX_LENGTH} characters` };
    changes.venue = venue;
  }

  const hasLat = input.latitude !== undefined;
  const hasLng = input.longitude !== undefined;
  if (hasLat || hasLng) {
    if (!hasLat || !hasLng) return { error: 'latitude and longitude go together' };
    const [latitude, longitude] = [finite(input.latitude), finite(input.longitude)];
    if (latitude == null || longitude == null) return { error: 'latitude and longitude must be numbers' };
    if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
      return { error: 'latitude must be within ±90 and longitude within ±180' };
    }
    position = { latitude, longitude };
  }

  if (!Object.keys(changes).length && !position) {
    return { error: 'Send at least one of concert_date, venue, or latitude and longitude' };
  }
  return { changes, position };
}

module.exports = { VENUE_MAX_LENGTH, parseConcertDate, parseConcertEdit, retitleForVenue };
