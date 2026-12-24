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

module.exports = { FORECAST_FIELDS, changesForecast };
