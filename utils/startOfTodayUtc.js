// A show scraped without a start time is stored at exactly 00:00 UTC on its
// day. Comparing its concert_date with the current instant calls it over from
// the first minute of the day it is played, so "upcoming" reads compare with
// the start of today instead, and "past" reads use the same boundary.
function startOfTodayUtc(now = new Date()) {
  const start = new Date(now);
  start.setUTCHours(0, 0, 0, 0);
  return start;
}

module.exports = { startOfTodayUtc };
