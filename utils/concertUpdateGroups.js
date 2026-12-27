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
const { billedActs } = require('./concertDedup');

const DAY_MS = 24 * 60 * 60 * 1000;

// Two dates of a tour with a longer gap than this between them are two tours.
const TOUR_GAP_DAYS = 30;

// A longer bill than this is a festival whether or not it is flagged as one,
// and who shares a festival's bill says nothing about who tours together.
const MAX_TOUR_BILL = 6;

const DEFAULT_MAX_GROUPS = 30;
const DEFAULT_MAX_CONCERTS_PER_GROUP = 50;

/**
 * Which tour each concert belongs to, as a Map from concert to an opaque id.
 *
 * Two dates are one tour when they are within TOUR_GAP_DAYS of each other, or
 * of a date between them, and are either titled after the same act or share two
 * acts. One shared act is not enough: a support band's next tour, with somebody
 * else, is other news.
 *
 * An act is a linked band, or a title that some bill here names. So "Club
 * Night" in two cities does not make a tour, and neither does a promoter that
 * was scraped into two lineups.
 */
function findTours(concerts) {
  const parent = new Map(concerts.map((c) => [c, c]));
  const root = (c) => {
    let at = c;
    while (parent.get(at) !== at) at = parent.get(at);
    parent.set(c, at);
    return at;
  };

  const bills = new Map(concerts.map((c) => [c, billedActs(c)]));
  const billed = new Set([...bills.values()].flatMap((names) => [...names]));
  const knownActs = new Set([
    ...concerts.flatMap((c) => c.participating_bands.map((b) => canonicalBandName(b.name))),
    ...concerts.map((c) => canonicalBandName(c.name)).filter((title) => billed.has(title)),
  ].filter(Boolean));

  const dates = new Map();
  const file = (tag, concert) => {
    if (!dates.has(tag)) dates.set(tag, []);
    dates.get(tag).push(concert);
  };
  for (const [concert, bill] of bills) {
    if (concert.festival || !concert.concert_date || bill.size > MAX_TOUR_BILL) continue;
    const title = canonicalBandName(concert.name);
    const headliner = knownActs.has(title) ? title : null;
    if (headliner) file(headliner, concert);
    const acts = [...new Set([...bill, title])].filter((act) => knownActs.has(act)).sort();
    acts.forEach((a, i) => acts.slice(i + 1).forEach((b) => file(`${a}+${b}`, concert)));
  }

  for (const shared of dates.values()) {
    shared.sort((a, b) => new Date(a.concert_date) - new Date(b.concert_date));
    for (let i = 1; i < shared.length; i++) {
      const gap = new Date(shared[i].concert_date) - new Date(shared[i - 1].concert_date);
      if (gap <= TOUR_GAP_DAYS * DAY_MS) parent.set(root(shared[i]), root(shared[i - 1]));
    }
  }
  return new Map(concerts.map((c) => [c, root(c)]));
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
 * @param {{maxGroups?: number, maxConcertsPerGroup?: number}} [options]
 * @returns {Array} groups, most recently announced first
 */
function groupConcertsByBand(concerts, options = {}) {
  const {
    maxGroups = DEFAULT_MAX_GROUPS,
    maxConcertsPerGroup = DEFAULT_MAX_CONCERTS_PER_GROUP,
  } = options;

  const listed = (concerts ?? []).filter((c) => c.participating_bands?.length > 0);
  const tours = findTours(listed);
  const byTour = new Map();
  for (const concert of listed) {
    const tour = tours.get(concert);
    if (!byTour.has(tour)) byTour.set(tour, []);
    byTour.get(tour).push(concert);
  }

  // Tours headed by the same bands share a row, and so do the shows that are
  // part of none. This also keeps `key` unique, which the client relies on.
  const byBill = new Map();
  for (const dates of byTour.values()) {
    const bands = bandsAcross(dates);
    const key = billKey(bands);
    if (!byBill.has(key)) byBill.set(key, { key, bands, concerts: [] });
    byBill.get(key).concerts.push(...dates);
  }

  return [...byBill.values()]
    // Order by the newest announcement, never by group size: a band with one
    // brand-new show should outrank a tour that was inserted last week.
    .map((group) => summarize(group, maxConcertsPerGroup))
    .sort((a, b) => b.newest_created_at - a.newest_created_at)
    .slice(0, maxGroups);
}

function summarize(group, maxConcertsPerGroup) {
  const byDate = [...group.concerts].sort(
    (a, b) => new Date(a.concert_date) - new Date(b.concert_date),
  );

  return {
    key: group.key,
    bands: group.bands,
    // The first of them alone, for a client that predates `bands`: it heads
    // the row with this one and still shows the rest as pills on the show.
    band: group.bands[0],
    // The true total, even when the list below is capped, so the row can say
    // "24 shows" while sending far fewer.
    count: byDate.length,
    first_date: byDate[0]?.concert_date ?? null,
    last_date: byDate[byDate.length - 1]?.concert_date ?? null,
    countries: countriesByFrequency(byDate),
    newest_created_at: group.concerts.reduce(
      (newest, c) => (new Date(c.created_at) > newest ? new Date(c.created_at) : newest),
      new Date(0),
    ),
    concerts: byDate.slice(0, maxConcertsPerGroup),
  };
}

// The same bands in any order are the same bill. Ids are compared as strings
// because they have arrived as both.
function billKey(bands) {
  return bands.map((b) => String(b.id)).sort().join('+');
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
