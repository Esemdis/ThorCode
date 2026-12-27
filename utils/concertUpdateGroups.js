/**
 * Grouping for the Updates panel's recent-concerts feed.
 *
 * The feed used to be a flat list of the newest future concerts, which meant a
 * band announcing a thirty-date tour filled every row and every other band's
 * news vanished. Collapsing each band's concerts into one group keeps a tour to
 * a single entry, so the panel stays a list of *bands with news* rather than a
 * list of dates.
 *
 * A group is headed by every wishlist band on it, not by one. A festival with
 * three of yours on it used to become three groups, each repeating the same
 * show; now it is one group headed by all three. A co-headline tour stacks the
 * same way, and a band's own shows stay under it alone.
 *
 * The dates of one tour are found before the bands are compared (THO-1359).
 * Listings of a tour rarely agree on who is playing: one date links the
 * headliner and both supports, the next only a support. Keyed on the bands
 * alone, one Northlane tour was a group for every subset of its bill.
 */
const { canonicalBandName } = require('./lineupNames');
const { billedActs, isFallbackName } = require('./concertDedup');

// Two dates with a longer gap than this between them are not joined as a tour.
const TOUR_GAP = 30 * 24 * 60 * 60 * 1000;

// A longer bill than this is a festival whether or not it is flagged as one,
// and who shares a festival's bill says nothing about who tours together.
const MAX_TOUR_BILL = 6;

// How far into a title a band's name is looked for.
const MAX_ACT_WORDS = 12;

const DEFAULT_MAX_GROUPS = 30;

/** What a title may name, canonically: all of it, and the band in "Band @ Venue". */
function titleNames(concert) {
  const name = concert.name ?? '';
  const names = isFallbackName(name) ? [name, name.split(/ @ | at /i)[0]] : [name];
  return names.map(canonicalBandName).filter(Boolean);
}

/**
 * The act a concert is titled after: the longest run of words the title opens
 * with that is one of `knownActs`, so "Northlane - Mirror Tour" is Northlane.
 * Word by word, so the band Hell does not make Hellfest its show. A title that
 * opens with none comes back as it is, since it may be a headliner no lineup
 * lists. Null for no title.
 */
function titledAfter(concert, knownActs) {
  const words = (concert.name ?? '').split(/\s+/).filter(Boolean).slice(0, MAX_ACT_WORDS);
  for (let count = words.length; count > 0; count--) {
    const act = canonicalBandName(words.slice(0, count).join(' '));
    if (knownActs.has(act)) return act;
  }
  return titleNames(concert).at(-1) ?? null;
}

/** The act most of a tour's dates are titled after, or null when none leads. */
function headlinerOf(runs) {
  const counts = new Map();
  for (const run of runs.filter(namesAnAct)) {
    counts.set(run.title, (counts.get(run.title) ?? 0) + run.days.length);
  }
  const [first, second] = [...counts].sort((a, b) => b[1] - a[1]);
  return first && first[1] > (second?.[1] ?? 0) ? first[0] : null;
}

/**
 * The concerts split into tours, a show that is part of none as a tour of one.
 *
 * Two dates are one tour when they share two acts and are within 30 days
 * of each other, or of dates between them that do. The title counts as an act,
 * so a night linked only to the support is still "Northlane with Vana". One
 * shared act is not enough: a band's next tour, with somebody else, is other
 * news. Nor are two when each date is titled after an act the other does not
 * have: that is one pair of supports out with two headliners.
 *
 * The strongest links are made first, by acts shared and then by days apart,
 * and none that would put two such headliners in one tour. A date that could
 * be on either tour goes to the one it has most in common with, whatever order
 * the rows arrive in.
 *
 * A date that names a single act joins the nearest tour that act headlines. It
 * never joins two tours to each other, and a support's own shows stay out of
 * the tour it supported.
 *
 * An act is a linked band, or a title that some bill here names. So "Club
 * Night" in two cities does not make a tour, and neither does a promoter that
 * was scraped into two lineups.
 */
function splitIntoTours(concerts) {
  const bills = new Map(concerts.map((c) => [c, billedActs(c)]));
  const billed = new Set([...bills.values()].flatMap((names) => [...names]));
  const knownActs = new Set([
    ...concerts.flatMap((c) => c.participating_bands.map((b) => canonicalBandName(b.name))),
    ...concerts.flatMap(titleNames).filter((title) => billed.has(title)),
  ].filter(Boolean));

  const tours = [];
  const listings = [];
  for (const concert of [...concerts].sort(byDateThenId)) {
    const bill = bills.get(concert);
    if (concert.festival || !concert.concert_date || bill.size > MAX_TOUR_BILL) {
      tours.push([concert]);
      continue;
    }
    const title = titledAfter(concert, knownActs);
    const acts = [...new Set([...bill, title])].filter((act) => knownActs.has(act)).sort();
    listings.push({ concert, title, acts, at: new Date(concert.concert_date).getTime() });
  }

  const several = joinRuns(listings.filter((l) => l.acts.length > 1));
  const joined = joinStrongestFirst(several);

  const headlined = new Map();
  for (const tour of joined) {
    const headliner = headlinerOf(tour.runs);
    if (!headliner) continue;
    if (!headlined.has(headliner)) headlined.set(headliner, []);
    headlined.get(headliner).push(...tour.runs.flatMap((run) => run.days.map((at) => ({ at, tour }))));
  }
  for (const { concert, title, acts, at } of listings.filter((l) => l.acts.length < 2)) {
    // A title that is not that act may be a headliner no lineup lists.
    const own = title === null || title === acts[0] ? headlined.get(acts[0]) ?? [] : [];
    const nearest = own.reduce((best, day) => (
      !best || Math.abs(day.at - at) < Math.abs(best.at - at) ? day : best), null);
    if (nearest && Math.abs(nearest.at - at) <= TOUR_GAP) nearest.tour.concerts.push(concert);
    else tours.push([concert]);
  }

  // Back in the order they arrived in, which is what settles a tie on the page.
  const arrival = new Map(concerts.map((c, i) => [c, i]));
  const byArrival = (a, b) => arrival.get(a) - arrival.get(b);
  return [...tours, ...joined.map((tour) => tour.concerts)]
    .map((dates) => dates.sort(byArrival))
    .sort((a, b) => byArrival(a[0], b[0]));
}

/** Soonest first, and by id within a day, so nothing here turns on arrival order. */
function byDateThenId(a, b) {
  return new Date(a.concert_date) - new Date(b.concert_date) || a.id - b.id;
}

/**
 * Dates with the same acts and title, none more than TOUR_GAP from the next, as
 * one run. Most of a tour is one of these, which leaves few to compare.
 *
 * @param {Array} listings - soonest first
 */
function joinRuns(listings) {
  const runs = [];
  const latest = new Map();
  for (const { concert, title, acts, at } of listings) {
    const key = JSON.stringify([title, acts]);
    let run = latest.get(key);
    if (!run || at - run.days.at(-1) > TOUR_GAP) {
      run = { title, acts, days: [], concerts: [] };
      latest.set(key, run);
      runs.push(run);
    }
    run.days.push(at);
    run.concerts.push(concert);
  }
  return runs;
}

/** The fewest ms between a day of one run and a day of the other. */
function apart(a, b) {
  let least = Infinity;
  for (let i = 0, j = 0; i < a.days.length && j < b.days.length;) {
    least = Math.min(least, Math.abs(a.days[i] - b.days[j]));
    if (a.days[i] < b.days[j]) i++; else j++;
  }
  return least;
}

/** Whether each run is titled after somebody the other does not have. */
function rivals(a, b) {
  return Boolean(a.title && b.title) && a.title !== b.title
    && !b.acts.includes(a.title) && !a.acts.includes(b.title);
}

// A title that is an act for certain. Of two rival titles one has to be, to keep
// two tours apart: "Mirror Tour Leeds" and "Mirror Tour Paris" do not link to
// each other, but may both belong with a third date.
const namesAnAct = (run) => run.acts.includes(run.title);

function joinStrongestFirst(runs) {
  const links = [];
  for (const [i, a] of runs.entries()) {
    for (const b of runs.slice(i + 1)) {
      const shared = a.acts.filter((act) => b.acts.includes(act)).length;
      if (shared < 2 || rivals(a, b)) continue;
      const gap = apart(a, b);
      if (gap <= TOUR_GAP) links.push({ a, b, shared, gap });
    }
  }
  links.sort((x, y) => y.shared - x.shared || x.gap - y.gap);

  const tourOf = new Map(runs.map((run) => [run, { runs: [run], concerts: [...run.concerts] }]));
  for (const { a, b } of links) {
    const [into, from] = [tourOf.get(a), tourOf.get(b)];
    if (into === from) continue;
    const apartFrom = (run) => from.runs.some((other) => (
      (namesAnAct(run) || namesAnAct(other)) && rivals(run, other)));
    if (into.runs.some(apartFrom)) continue;
    into.runs.push(...from.runs);
    into.concerts.push(...from.concerts);
    for (const run of from.runs) tourOf.set(run, into);
  }
  return [...new Set(tourOf.values())];
}

/** The wishlist bands across some concerts, the one on most of them first. */
function bandsAcross(concerts) {
  const seen = new Map();
  for (const concert of concerts) {
    for (const band of new Map(concert.participating_bands.map((b) => [String(b.id), b])).values()) {
      const entry = seen.get(String(band.id)) ?? { band, count: 0 };
      entry.count += 1;
      seen.set(String(band.id), entry);
    }
  }
  return [...seen.values()].sort((a, b) => b.count - a.count).map((entry) => entry.band);
}

/**
 * Collapse concerts into one group per tour, and what is left into one group
 * per set of wishlist bands on the bill.
 *
 * @param {Array} concerts concerts carrying `participating_bands` (only the
 *   wishlist's own), newest-inserted first
 * @param {{maxGroups?: number, alongside?: Array}} [options] `alongside` is
 *   concerts the reader has seen before: they help to tell what is one tour,
 *   and are left out of the groups
 * @returns {Array} groups, most recently announced first
 */
function groupConcertsByBand(concerts, options = {}) {
  const { maxGroups = DEFAULT_MAX_GROUPS, alongside = [] } = options;

  const seen = new Set(alongside);
  const listed = [...(concerts ?? []), ...alongside].filter((c) => c.participating_bands?.length > 0);
  const byKey = new Map();
  for (const dates of splitIntoTours(listed)) {
    const bands = bandsAcross(dates);
    // A tour whose dates list different bands is a row of its own. Keyed on its
    // bands alone, it would take in a festival or a later tour with the same
    // ones. Everything else is stacked by the bands on the bill.
    const mixed = dates.some((date) => billKey(date.participating_bands) !== billKey(bands));
    const key = mixed ? `${billKey(bands)}@${Math.min(...dates.map((date) => date.id))}` : billKey(bands);
    if (!byKey.has(key)) byKey.set(key, { key, bands, concerts: [] });
    byKey.get(key).concerts.push(...dates);
  }

  return [...byKey.values()]
    .map((group) => ({ ...group, concerts: group.concerts.filter((c) => !seen.has(c)) }))
    .filter((group) => group.concerts.length > 0)
    // Order by the newest announcement, never by group size: a band with one
    // brand-new show should outrank a tour that was inserted last week.
    .map(summarize)
    .sort((a, b) => b.newest_created_at - a.newest_created_at)
    .slice(0, maxGroups);
}

function summarize(group) {
  const byDate = [...group.concerts].sort(
    (a, b) => new Date(a.concert_date) - new Date(b.concert_date),
  );

  return {
    key: group.key,
    bands: group.bands,
    // The first of them alone, for a client that predates `bands`: it heads
    // the row with this one and still shows the rest as pills on the show.
    band: group.bands[0],
    count: byDate.length,
    first_date: byDate[0]?.concert_date ?? null,
    last_date: byDate[byDate.length - 1]?.concert_date ?? null,
    countries: countriesByFrequency(byDate),
    newest_created_at: group.concerts.reduce(
      (newest, c) => (new Date(c.created_at) > newest ? new Date(c.created_at) : newest),
      new Date(0),
    ),
    concerts: byDate,
  };
}

// The same bands in any order are the same bill. Ids are compared as strings
// because they have arrived as both.
function billKey(bands) {
  return [...new Set(bands.map((b) => String(b.id)))].sort().join('+');
}

// Most-visited country first, so a tour reads as "SE · NO · DK" with its centre
// of gravity at the front rather than in whatever order the rows arrived.
function countriesByFrequency(concerts) {
  const counts = new Map();
  for (const { country } of concerts) {
    if (!country) continue;
    counts.set(country, (counts.get(country) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([code]) => code);
}

module.exports = { groupConcertsByBand };
