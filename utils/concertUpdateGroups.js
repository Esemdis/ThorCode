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

const DAY_MS = 24 * 60 * 60 * 1000;

// Two dates with a longer gap than this between them are not joined as a tour.
const TOUR_GAP_DAYS = 30;

// A longer bill than this is a festival whether or not it is flagged as one,
// and who shares a festival's bill says nothing about who tours together.
const MAX_TOUR_BILL = 6;

// How far into a title a band's name is looked for.
const MAX_ACT_WORDS = 12;

const DEFAULT_MAX_GROUPS = 30;
const DEFAULT_MAX_CONCERTS_PER_GROUP = 50;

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
function headlinerOf(dates, titles, actsOn) {
  const counts = new Map();
  for (const date of dates) {
    const title = titles.get(date);
    if (actsOn.get(date)?.includes(title)) counts.set(title, (counts.get(title) ?? 0) + 1);
  }
  const [first, second] = [...counts].sort((a, b) => b[1] - a[1]);
  return first && first[1] > (second?.[1] ?? 0) ? first[0] : null;
}

/**
 * The concerts split into tours, a show that is part of none as a tour of one.
 *
 * Two dates are one tour when they share two acts and are within TOUR_GAP_DAYS
 * of each other, or of dates between them that do. The title counts as an act,
 * so a night linked only to the support is still "Northlane with Vana". One
 * shared act is not enough: a band's next tour, with somebody else, is other
 * news. Nor are two when each date is titled after an act the other does not
 * have: that is one pair of supports out with two headliners.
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

  const titles = new Map();
  const actsOn = new Map();
  for (const [concert, bill] of bills) {
    if (concert.festival || !concert.concert_date || bill.size > MAX_TOUR_BILL) continue;
    const title = titledAfter(concert, knownActs);
    titles.set(concert, title);
    actsOn.set(concert, [...new Set([...bill, title])].filter((act) => knownActs.has(act)).sort());
  }

  // Each tour with its dates, the acts on them, and which of those acts one is
  // titled after.
  const tourOf = new Map(concerts.map((c) => {
    const acts = new Set(actsOn.get(c));
    return [c, { dates: [c], acts, headliners: new Set([titles.get(c)].filter((title) => acts.has(title))) }];
  }));
  const join = (a, b) => {
    const [into, from] = [tourOf.get(a), tourOf.get(b)];
    if (into === from) return;
    for (const date of from.dates) { into.dates.push(date); tourOf.set(date, into); }
    for (const act of from.acts) into.acts.add(act);
    for (const act of from.headliners) into.headliners.add(act);
  };
  const strangers = (headliners, acts) => [...headliners].some((act) => !acts.has(act));
  // Asked of the tours and not only of the two dates: one titled after a
  // support, or after nobody, fits either headliner and would join them.
  const rivalTours = (a, b) => {
    const [tourA, tourB] = [tourOf.get(a), tourOf.get(b)];
    return strangers(tourA.headliners, tourB.acts) && strangers(tourB.headliners, tourA.acts);
  };
  const playedAt = new Map(concerts.map((c) => [c, new Date(c.concert_date).getTime()]));
  const gap = (a, b) => Math.abs(playedAt.get(a) - playedAt.get(b));

  const rivalTitles = (a, b) => {
    const [titleA, titleB] = [titles.get(a), titles.get(b)];
    return titleA && titleB && titleA !== titleB && !actsOn.get(b).includes(titleA) && !actsOn.get(a).includes(titleB);
  };

  const byPair = new Map();
  for (const [concert, acts] of actsOn) {
    acts.forEach((a, i) => acts.slice(i + 1).forEach((b) => {
      const pair = `${a}+${b}`;
      if (!byPair.has(pair)) byPair.set(pair, []);
      byPair.get(pair).push(concert);
    }));
  }
  for (const dates of byPair.values()) {
    dates.sort((a, b) => playedAt.get(a) - playedAt.get(b));
    // Each against every later date in reach, not only the next: two headliners
    // sharing their supports have their dates mixed together here.
    dates.forEach((date, i) => {
      for (let j = i + 1; j < dates.length && gap(date, dates[j]) <= TOUR_GAP_DAYS * DAY_MS; j++) {
        if (!rivalTitles(date, dates[j]) && !rivalTours(date, dates[j])) join(date, dates[j]);
      }
    });
  }

  // Settled before any single-act date joins, so none of them decides who
  // headlines the tour the next one is measured against.
  const headlined = new Map();
  for (const tour of new Set(tourOf.values())) {
    const headliner = headlinerOf(tour.dates, titles, actsOn);
    if (!headliner) continue;
    const dates = tour.dates.filter((date) => actsOn.get(date)?.length > 1);
    headlined.set(headliner, [...(headlined.get(headliner) ?? []), ...dates]);
  }
  for (const [concert, acts] of actsOn) {
    // A title that is not that act may be a headliner no lineup lists.
    if (acts.length !== 1 || (titles.get(concert) ?? acts[0]) !== acts[0]) continue;
    let nearest = null;
    for (const date of headlined.get(acts[0]) ?? []) {
      if (!nearest || gap(concert, date) < gap(concert, nearest)) nearest = date;
    }
    if (nearest && gap(concert, nearest) <= TOUR_GAP_DAYS * DAY_MS) join(nearest, concert);
  }
  return [...new Set(tourOf.values())].map((tour) => tour.dates);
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
