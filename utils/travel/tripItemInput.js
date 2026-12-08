/**
 * Validate and normalise what a client sends when adding or editing a trip
 * item.
 *
 * The routes parsed their bodies inline and trusted the types: a number where
 * text was expected threw on .trim(), a name over the column's 200 characters
 * failed in Postgres, a PATCH with no body destructured undefined (Express 5
 * leaves req.body unset), and an empty status or a null sort_order reached
 * Prisma — each a 500 with nothing to say what was wrong. Same shape as
 * gearInput.js — `{ data }` or `{ error }` — so the routes answer 400 with a
 * sentence the app can show.
 *
 * `partial` separates a PATCH from a POST: on a create, absent fields take
 * their defaults; on an update, absent fields stay absent so they are not
 * overwritten with them. The gear and the bag need the database to check, and
 * the route does that. worn and per_day are left out of a create's data when
 * not sent, because the route fills them from the linked gear.
 */
const { INT32_MAX, NOTE_MAX_LENGTH, text } = require('./fields');

const VALID_STATUSES = ['NEED_TO_BUY', 'BOUGHT', 'PACKED', 'NOT_PACKED'];

// A gear id or a sort position that is not a whole number reached Prisma as
// NaN or a string and failed as a 500. Anything falsy means "none" for the
// gear link, as the handlers read it. Digits only for an id, because parseInt
// reads it afterwards: `true` and "1e3" are whole numbers to Number() and NaN
// and 1 to parseInt.
const isId = (v) => (typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v)))
  && Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= INT32_MAX;

// A day's count is a small whole number; null clears it (THO-1056).
const PER_DAY_MAX = 1000;

// sort_order is an Int column: a whole number past INT32 failed in Postgres.
function numberProblem({ gear_item_id, sort_order, per_day }) {
  if (gear_item_id && !isId(gear_item_id)) {
    return 'gear_item_id must be a gear item id';
  }
  if (sort_order != null && !(Number.isInteger(sort_order) && Math.abs(sort_order) <= INT32_MAX)) {
    return 'sort_order must be a whole number';
  }
  if (per_day != null && !(Number.isInteger(per_day) && per_day >= 1 && per_day <= PER_DAY_MAX)) {
    return `per_day must be a whole number from 1 to ${PER_DAY_MAX}, or null`;
  }
  return null;
}

// The column is Text, so only this stopped a megabyte note riding along on
// every read of the packing list (THO-981).
const NOTE_PROBLEM = `note must be text of at most ${NOTE_MAX_LENGTH} characters`;

const BAG_PROBLEM = 'bag_id must be a gear item id';

// Column widths, from schema.prisma.
const TEXT_FIELDS = [['category', 100], ['url', 500]];

function normaliseTripItemInput(body, { partial = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: "Send the item's fields as a JSON object" };
  }
  const data = {};
  const given = (field) => body[field] !== undefined;

  if (given('name') || !partial) {
    const name = text(body.name, 200);
    if (!name) return { error: 'name must be text of 1 to 200 characters' };
    data.name = name;
  }

  for (const [field, max] of TEXT_FIELDS) {
    if (!given(field) && partial) continue;
    const value = text(body[field], max);
    if (value === undefined) return { error: `${field} must be text of at most ${max} characters` };
    data[field] = value;
  }

  if (given('note') || !partial) {
    const note = text(body.note, NOTE_MAX_LENGTH);
    if (note === undefined) return { error: NOTE_PROBLEM };
    data.note = note;
  }

  // A create has always read a falsy status as the default; an edit that
  // sends an empty one used to reach Prisma and fail as a 500.
  if (!partial) {
    if (body.status && !VALID_STATUSES.includes(body.status)) return { error: 'Invalid status' };
    data.status = body.status || 'BOUGHT';
  } else if (given('status')) {
    if (!VALID_STATUSES.includes(body.status)) return { error: 'Invalid status' };
    data.status = body.status;
  }

  const problem = numberProblem(body);
  if (problem) return { error: problem };
  if (partial) {
    if (body.sort_order === null) return { error: 'sort_order must be a whole number' };
    if (given('sort_order')) data.sort_order = body.sort_order;
  } else {
    data.sort_order = body.sort_order ?? 0;
  }

  if (given('gear_item_id') || !partial) {
    data.gear_item_id = body.gear_item_id ? parseInt(body.gear_item_id, 10) : null;
  }

  // An id sets the bag, null (or '') clears it.
  if (given('bag_id')) {
    if (body.bag_id === null || body.bag_id === '') data.bag_id = null;
    else if (isId(body.bag_id)) data.bag_id = Number(body.bag_id);
    else return { error: BAG_PROBLEM };
  }

  if (given('worn')) data.worn = Boolean(body.worn);
  if (given('per_day')) data.per_day = body.per_day;

  return { data };
}

module.exports = { normaliseTripItemInput, isId, VALID_STATUSES, numberProblem, NOTE_PROBLEM };
