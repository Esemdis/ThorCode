/**
 * Whether an edit to a trip makes its stored forecast one for the wrong place or
 * days (THO-1320). travel-bag sends every field on each save, so what was sent is
 * compared with what the trip had: a new name must not cost it a good forecast.
 *
 * `before` is the trip as stored, `data` what normaliseTripInput made of the edit.
 */
const FORECAST_FIELDS = ['destination', 'start_date', 'end_date'];

const comparable = (value) => (value instanceof Date ? value.getTime() : value ?? null);

function changesForecast(before, data) {
  return FORECAST_FIELDS.some((field) => field in data && comparable(data[field]) !== comparable(before[field]));
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}(T00:00:00(\.000)?Z)?$/;

function parseDay(value) {
  if (typeof value !== 'string' || !ISO_DAY.test(value)) return null;
  const day = new Date(value);
  // JavaScript rolls 30 February over to March, which would match the wrong trip.
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(value.slice(0, 10)) ? day : null;
}

/**
 * The place and days a forecast was fetched for, as a `where` (THO-1324). A sync spends
 * minutes between reading the trips and storing their forecasts, and an edit in between
 * must win. The sync sends back what weather-pending gave it.
 *
 * `{ where: {} }` when it sent none of the fields: a python-crohn from before this change.
 * `{ error }` when they are incomplete or malformed, since matching on half of them would
 * store a forecast nobody checked.
 */
function forecastedFor(update) {
  if (FORECAST_FIELDS.every((field) => update[field] === undefined)) return { where: {} };
  const { destination } = update;
  const start_date = parseDay(update.start_date);
  const end_date = parseDay(update.end_date);
  if (typeof destination !== 'string' || !start_date || !end_date) {
    return { error: 'An entry that says what its forecast is for needs destination, start_date and end_date' };
  }
  return { where: { destination, start_date, end_date } };
}

module.exports = { FORECAST_FIELDS, changesForecast, forecastedFor };
