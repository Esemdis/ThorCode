/**
 * Whether an edit to a show makes its stored weather one for the wrong day or
 * place (THO-1408). Weather is fetched for the show's position and date, so a
 * show moved to Barcelona in July kept Stockholm's April weather until 16 days
 * before it (weather-pending hands out a show that has weather only then).
 *
 * `before` is the show as stored, `data` the fields about to be written.
 * Compared by calendar day in UTC, the way concert_date is stored: a start time
 * filled in for the same day must not cost the show its weather. Position is
 * compared as a number, because Concert keeps it as text.
 */
const DAY_MS = 24 * 60 * 60 * 1000;

const dayOf = (value) => {
  if (value == null) return null;
  const at = new Date(value).getTime();
  return Number.isNaN(at) ? null : Math.floor(at / DAY_MS);
};

const coordOf = (value) => {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : null;
};

function changesConcertWeather(before, data) {
  if ('concert_date' in data && dayOf(data.concert_date) !== dayOf(before.concert_date)) return true;
  return ['latitude', 'longitude'].some((field) => field in data && coordOf(data[field]) !== coordOf(before[field]));
}

module.exports = { changesConcertWeather };
