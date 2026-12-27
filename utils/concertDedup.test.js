import { describe, it, expect, vi } from 'vitest';
import { haversineKm, stringSimilarity, venueContains, detectFestivalCluster, deduplicateByCoords, deduplicateConcerts, checkDuplicateConcert, mergedFields } from './concertDedup.js';

describe('haversineKm', () => {
  it('is 0 for the same point', () => {
    expect(haversineKm(48.8566, 2.3522, 48.8566, 2.3522)).toBe(0);
  });

  it('is roughly 111km per degree of latitude', () => {
    expect(haversineKm(0, 0, 1, 0)).toBeCloseTo(111.2, 0);
  });
});

describe('stringSimilarity', () => {
  it('is 1 for identical strings', () => {
    expect(stringSimilarity('Wacken Open Air', 'Wacken Open Air')).toBe(1);
  });

  it('is case- and punctuation-insensitive', () => {
    expect(stringSimilarity('Booking.com', 'BOOKING COM')).toBe(1);
  });

  it('is 0 when either string is empty after normalization', () => {
    expect(stringSimilarity('', 'Venue')).toBe(0);
    expect(stringSimilarity('!!!', 'Venue')).toBe(0);
  });

  it('is 0 for completely unrelated strings', () => {
    expect(stringSimilarity('Zenith De Paris', 'Xyzabc Qwerty')).toBeLessThan(0.3);
  });

  it('scores high for a near-identical string with one typo', () => {
    expect(stringSimilarity('Resurrection Fest', 'Resurection Fest')).toBeGreaterThan(0.85);
  });
});

describe('venueContains', () => {
  it('is true when the shorter name is contained in the longer one', () => {
    expect(venueContains('Zenith De Nancy - Amphitheatre Plein Air', 'Amphitheatre Plein Air')).toBe(true);
  });

  it('is false when the shorter fragment is under 10 chars, even if contained', () => {
    expect(venueContains('Zenith De Nancy', 'Zenith')).toBe(false);
  });

  it('is false for unrelated venue names', () => {
    expect(venueContains('Zenith De Nancy', 'Wacken Festivalgelaende')).toBe(false);
  });
});

describe('detectFestivalCluster', () => {
  // Bandsintown scrapes a festival as one page per artist, so no single
  // incoming row's own bill is ever big enough on its own — the signal only
  // shows up once you look at every stored row sharing the event name.
  const stageRow = (id, band, over = {}) => ({
    id,
    name: 'Graspop Metal Meeting 2025',
    city: 'Dessel',
    concert_date: new Date('2025-06-20T00:00:00Z'),
    bands: [{ band }],
    ...over,
  });

  it('is false when nothing nearby shares the event name', () => {
    const incoming = { name: 'grandson @ Graspop Metal Meeting 2025', city: 'Dessel', concert_date: '2025-06-20T00:00:00Z' };
    const { isFestival, matches } = detectFestivalCluster(incoming, [1], []);
    expect(isFestival).toBe(false);
    expect(matches).toEqual([]);
  });

  it('is false when the incoming concert has no name to cluster by', () => {
    const incoming = { city: 'Dessel', concert_date: '2025-06-20T00:00:00Z' };
    const { isFestival } = detectFestivalCluster(incoming, [1], [stageRow(1, 2)]);
    expect(isFestival).toBe(false);
  });

  it('is true once the matched rows span more than one calendar day', () => {
    const incoming = { name: 'Slipknot @ Graspop Metal Meeting 2025', city: 'Dessel', concert_date: '2025-06-21T00:00:00Z' };
    const matches = [stageRow(1, 2, { concert_date: new Date('2025-06-20T00:00:00Z') })];
    const { isFestival } = detectFestivalCluster(incoming, [3], matches);
    expect(isFestival).toBe(true);
  });

  it('is true once the bands across the matched rows add up past five, same day', () => {
    const incoming = { name: 'Poppy @ Graspop Metal Meeting 2025', city: 'Dessel', concert_date: '2025-06-20T00:00:00Z' };
    const matches = [1, 2, 3, 4].map((id) => stageRow(id, id + 10));
    const { isFestival } = detectFestivalCluster(incoming, [99], matches);
    // 4 matched bands + the incoming band = 5.
    expect(isFestival).toBe(true);
  });

  it('is false when the bill stays small and confined to one day', () => {
    const incoming = { name: 'Nordic Noise 2026', venue: 'Amager Bio', city: 'Copenhagen', concert_date: '2026-06-01T00:00:00Z' };
    const matches = [{ id: 1, name: 'Nordic Noise 2026', venue: 'Amager Bio', city: 'Copenhagen', concert_date: new Date('2026-06-01T00:00:00Z'), bands: [{ band: 2 }] }];
    const { isFestival } = detectFestivalCluster(incoming, [1], matches);
    expect(isFestival).toBe(false);
  });

  // The regression that made the venue check necessary: normalizeEventName
  // strips the artist prefix, so a band's second night in the same room
  // reduced to the identical "fallan" as its first and read as a two-day
  // festival — merging two concerts the rest of this file works to keep apart.
  it('does not read a band\'s second night at one venue as a festival', () => {
    const incoming = { name: 'THROWN @ Fållan', venue: 'Fållan', city: 'Johanneshov', concert_date: '2026-11-28T19:00:00Z' };
    const matches = [{ id: 1, name: 'THROWN @ Fållan', venue: 'Fållan', city: 'Johanneshov', concert_date: new Date('2026-11-27T19:00:00Z'), bands: [{ band: 93 }] }];
    const { isFestival, matches: kept } = detectFestivalCluster(incoming, [93], matches);
    expect(kept).toEqual([]);
    expect(isFestival).toBe(false);
  });

  // The other side of that check: an artist-centric listing whose "@" leads
  // to the festival rather than the field it is held on is exactly the row
  // the scraper's own bill-length rule cannot flag, and must survive.
  it('still clusters an artist-centric listing named for the festival', () => {
    const incoming = { name: 'Slipknot @ Graspop Metal Meeting 2025', venue: 'Festivalterrein Stenehei', city: 'Dessel', concert_date: '2025-06-21T00:00:00Z' };
    const matches = [stageRow(1, 2, { venue: 'South Stage', name: 'Poppy @ Graspop Metal Meeting 2025' })];
    const { isFestival } = detectFestivalCluster(incoming, [3], matches);
    expect(isFestival).toBe(true);
  });

  // Found by running the backfill against real rows: an event named for the
  // band itself carries no "@" at all, so the venue check above never saw it,
  // and two Leeds dates a week apart read as a two-day festival.
  it('does not read a band playing one city twice as a festival', () => {
    const bandRow = (id, day, venue) => ({
      id, name: 'Citizen', venue, city: 'Leeds',
      concert_date: new Date(day),
      bands: [{ band: id, band_rel: { name: 'Citizen' } }],
    });
    const incoming = { name: 'Citizen', venue: 'Stylus', city: 'Leeds', concert_date: '2026-10-25T00:00:00Z' };
    const { isFestival, matches } = detectFestivalCluster(
      incoming, [7], [bandRow(1, '2026-10-21T00:00:00Z', 'Project House')], ['Citizen'],
    );
    expect(matches).toEqual([]);
    expect(isFestival).toBe(false);
  });

  // The same shape from the other direction: the incoming row is not named
  // after its own act, but the stored one is, so it must not be clustered in.
  it('ignores a stored row titled after its own act', () => {
    const incoming = { name: 'Rock The Lakes 2026', venue: 'Rock The Lakes Festival', city: 'Cudrefin', concert_date: '2026-08-16T00:00:00Z' };
    const stored = {
      id: 1, name: 'A$AP Rocky', venue: 'Atlas Arena', city: 'Cudrefin',
      concert_date: new Date('2026-08-14T00:00:00Z'),
      bands: [{ band: 5, band_rel: { name: 'A$AP Rocky' } }],
    };
    const { matches } = detectFestivalCluster(incoming, [3], [stored], ['Imminence']);
    expect(matches).toEqual([]);
  });

  it('leaves out a same-named show in a different city', () => {
    const incoming = { name: 'Graspop Metal Meeting 2025', city: 'Dessel', concert_date: '2025-06-20T00:00:00Z' };
    const matches = [stageRow(1, 2, { city: 'Copenhagen' })];
    const { isFestival, matches: kept } = detectFestivalCluster(incoming, [3], matches);
    expect(kept).toEqual([]);
    expect(isFestival).toBe(false);
  });
});

describe('deduplicateByCoords', () => {
  it('keeps only the entry with the most bands when coordinates coincide', () => {
    const concerts = [
      { latitude: 48.8566, longitude: 2.3522, bands: [1] },
      { latitude: 48.8566, longitude: 2.3522, bands: [1, 2, 3] },
    ];
    const result = deduplicateByCoords(concerts);
    expect(result).toHaveLength(1);
    expect(result[0].bands).toEqual([1, 2, 3]);
  });

  it('keeps concerts at distinct coordinates separate', () => {
    const concerts = [
      { latitude: 48.8566, longitude: 2.3522, bands: [1] },
      { latitude: 51.5074, longitude: -0.1278, bands: [2] },
    ];
    expect(deduplicateByCoords(concerts)).toHaveLength(2);
  });

  it('passes concerts without coordinates through unchanged', () => {
    const concerts = [{ bands: [1] }, { bands: [2] }];
    expect(deduplicateByCoords(concerts)).toHaveLength(2);
  });

  it('keeps both nights of a two-night stand at one venue', () => {
    // The coordinates are identical to the metre; only the day differs. Keyed on
    // position alone this dropped the second night before it reached the DB.
    const concerts = [
      { name: 'Night 1', latitude: 59.2964153, longitude: 18.0755919, concert_date: '2026-11-27T19:00:00Z', bands: [1] },
      { name: 'Night 2', latitude: 59.2964153, longitude: 18.0755919, concert_date: '2026-11-28T19:00:00Z', bands: [1] },
    ];
    expect(deduplicateByCoords(concerts).map((c) => c.name)).toEqual(['Night 1', 'Night 2']);
  });

  it('still collapses two reports of the same show on the same day', () => {
    const concerts = [
      { latitude: 48.8566, longitude: 2.3522, concert_date: '2026-06-01T20:00:00Z', bands: [1] },
      { latitude: 48.8566, longitude: 2.3522, concert_date: '2026-06-01T18:30:00Z', bands: [1, 2, 3] },
    ];
    const result = deduplicateByCoords(concerts);
    expect(result).toHaveLength(1);
    expect(result[0].bands).toEqual([1, 2, 3]);
  });

  it('folds the dropped source\'s tickets, bill and name into the survivor', () => {
    // One band on each row, so the bill length ties and the first — Songkick,
    // which the job scrapes first — survives. Everything Bandsintown saw of
    // the show used to go with the row it was on.
    const concerts = [
      {
        source: 'songkick', name: 'Slipknot @ Festivalgelände', bands: [1], url: null,
        latitude: 54.0247, longitude: 9.3733, concert_date: '2026-07-30T18:00:00Z',
        on_sale: true, sold_out: false, ticket_sale_start: '2026-02-01T00:00:00Z',
        price_min: null, metadata: null, festival: false,
      },
      {
        source: 'bandsintown', name: 'Wacken Open Air 2026', bands: [1], url: 'https://bit/e/1',
        latitude: 54.0247, longitude: 9.3733, concert_date: '2026-07-30T20:00:00Z',
        on_sale: false, sold_out: true, ticket_sale_start: null,
        price_min: 280, price_max: 320, price_currency: 'EUR',
        metadata: JSON.stringify(['Slipknot', 'Megadeth', 'Testament']), festival: true,
      },
    ];
    const [merged, ...rest] = deduplicateByCoords(concerts);
    expect(rest).toEqual([]);
    // The survivor's own date and source, untouched: which of the two a stored
    // time means is read back off the source.
    expect(merged.source).toBe('songkick');
    expect(merged.concert_date).toBe('2026-07-30T18:00:00Z');
    expect(merged.sold_out).toBe(true);
    expect(merged.on_sale).toBe(false);
    expect(merged.ticket_sale_start).toBe('2026-02-01T00:00:00Z');
    expect(merged.price_min).toBe(280);
    expect(merged.price_currency).toBe('EUR');
    expect(JSON.parse(merged.metadata)).toEqual(['Slipknot', 'Megadeth', 'Testament']);
    expect(merged.festival).toBe(true);
    expect(merged.name).toBe('Wacken Open Air 2026');
    expect(merged.url).toBe('https://bit/e/1');
  });

  it('does not let a source with nothing to say clear what the other saw', () => {
    const concerts = [
      {
        name: 'Graspop Metal Meeting 2026', bands: [1], latitude: 51.24, longitude: 5.11,
        concert_date: '2026-06-18T12:00:00Z', on_sale: true, sold_out: false,
        ticket_sale_start: '2026-01-10T00:00:00Z',
        metadata: JSON.stringify(['Korn', 'Gojira']),
      },
      {
        name: 'Korn @ Festivalpark', bands: [1], latitude: 51.24, longitude: 5.11,
        concert_date: '2026-06-18T14:00:00Z', on_sale: false, sold_out: false,
        ticket_sale_start: null, metadata: JSON.stringify(['Korn']),
      },
    ];
    const [merged] = deduplicateByCoords(concerts);
    expect(merged.on_sale).toBe(true);
    expect(merged.sold_out).toBe(false);
    expect(merged.ticket_sale_start).toBe('2026-01-10T00:00:00Z');
    expect(JSON.parse(merged.metadata)).toEqual(['Korn', 'Gojira']);
    expect(merged.name).toBe('Graspop Metal Meeting 2026');
  });

  it('leaves the tickets unsaid when neither source said anything', () => {
    // null is not "no": both sites mark a listing in stock by default, so a
    // scraper with nothing specific to report sends nothing, and the stored
    // row must keep what it had rather than be told false.
    const concerts = [
      { bands: [1], latitude: 51.24, longitude: 5.11, concert_date: '2026-06-18T12:00:00Z', on_sale: null, sold_out: null },
      { bands: [1], latitude: 51.24, longitude: 5.11, concert_date: '2026-06-18T14:00:00Z', on_sale: null, sold_out: null },
    ];
    const [merged] = deduplicateByCoords(concerts);
    expect(merged.on_sale).toBeNull();
    expect(merged.sold_out).toBeNull();
    expect(merged.ticket_sale_start).toBeNull();
  });

  it('keeps two shows apart when neither has a usable coordinate', () => {
    // Non-null nonsense used to round to one "NaN:NaN" cell, so two unrelated
    // shows on a day shared a bucket and one of them never reached the DB.
    const concerts = [
      { name: 'Paris', latitude: '', longitude: '', concert_date: '2026-06-01T20:00:00Z', bands: [1] },
      { name: 'Oslo', latitude: 'N/A', longitude: 'N/A', concert_date: '2026-06-01T19:00:00Z', bands: [2, 3] },
    ];
    expect(deduplicateByCoords(concerts).map((c) => c.name)).toEqual(['Paris', 'Oslo']);
  });

  it('treats an unparseable date as undated rather than throwing', () => {
    const concerts = [
      { latitude: 48.8566, longitude: 2.3522, concert_date: 'not a date', bands: [1] },
      { latitude: 48.8566, longitude: 2.3522, concert_date: 'also not a date', bands: [1, 2] },
    ];
    const result = deduplicateByCoords(concerts);
    expect(result).toHaveLength(1);
    expect(result[0].bands).toEqual([1, 2]);
  });
});

describe('deduplicateConcerts', () => {
  it('drops a same-event duplicate: matching name, venue, date, and area', () => {
    const concerts = [
      {
        name: 'Imminence @ Trabendo', venue: 'Le Trabendo', city: 'Paris',
        latitude: 48.8619, longitude: 2.3903,
        concert_date: '2026-09-10T20:00:00Z', participating_bands: [{ id: 1 }],
      },
      {
        name: 'Imminence @ Trabendo', venue: 'Le Trabendo', city: 'Paris',
        latitude: 48.8619, longitude: 2.3903,
        concert_date: '2026-09-10T20:00:00Z', participating_bands: [{ id: 1 }],
      },
    ];
    expect(deduplicateConcerts(concerts)).toHaveLength(1);
  });

  it('keeps distinct events at the same venue on different dates', () => {
    const concerts = [
      {
        name: 'Band A', venue: 'Zenith', city: 'Paris',
        latitude: 48.8619, longitude: 2.3903,
        concert_date: '2026-09-10T20:00:00Z', participating_bands: [{ id: 1 }],
      },
      {
        name: 'Band B', venue: 'Zenith', city: 'Paris',
        latitude: 48.8619, longitude: 2.3903,
        concert_date: '2026-11-01T20:00:00Z', participating_bands: [{ id: 2 }],
      },
    ];
    expect(deduplicateConcerts(concerts)).toHaveLength(2);
  });

  it('merges same-day, same-city concerts that share a participating band', () => {
    const concerts = [
      {
        name: 'Opening Act', venue: 'Zenith', city: 'Paris',
        concert_date: '2026-09-10T18:00:00Z',
        participating_bands: [{ id: 1 }],
      },
      {
        name: 'Headline Show', venue: 'Zenith Annex', city: 'Paris',
        concert_date: '2026-09-10T20:00:00Z',
        participating_bands: [{ id: 1 }, { id: 2 }],
      },
    ];
    const result = deduplicateConcerts(concerts);
    expect(result).toHaveLength(1);
    expect(result[0].participating_bands.map((b) => b.id).sort()).toEqual([1, 2]);
  });

  it('does not merge two festivals sharing a band on the same day', () => {
    // Distinct enough names/venues that pass 1 (same-event dedup) leaves both
    // alone — this isolates pass 2's "don't merge festivals" rule specifically.
    const concerts = [
      {
        name: 'Rock Fest', venue: 'City Park', city: 'Berlin', festival: true,
        concert_date: '2026-08-01T12:00:00Z',
        participating_bands: [{ id: 1 }],
      },
      {
        name: 'Metal Mania', venue: 'Olympic Stadium', city: 'Berlin', festival: true,
        concert_date: '2026-08-01T12:00:00Z',
        participating_bands: [{ id: 1 }],
      },
    ];
    expect(deduplicateConcerts(concerts)).toHaveLength(2);
  });

  it('passes concerts with no name, venue, or date straight through', () => {
    const concerts = [{ participating_bands: [] }, { participating_bands: [] }];
    expect(deduplicateConcerts(concerts)).toHaveLength(2);
  });

  it('keeps the headline record when a support act\'s own listing merges into it', () => {
    // The Glasgow rows, in the order the wishlist happened to serve them. The
    // support act's row is a Bandsintown listing under the fallback "Band @
    // Venue" name and the room next door; the headline row is the gig itself.
    // Merging is order-driven, so arriving first used to make the support act's
    // listing the surviving record and title the gig after it.
    const supportListing = {
      id: 13899, name: 'As December Falls @ SWG3 Garden', venue: 'SWG3 Garden', city: 'Glasgow',
      concert_date: '2026-09-08T17:00:00Z', source: 'bandsintown',
      participating_bands: [{ id: 226 }],
    };
    const headlineShow = {
      id: 12818, name: 'Dance Gavin Dance', venue: 'Galvanizers SWG3', city: 'Glasgow',
      concert_date: '2026-09-08T19:00:00Z', source: null,
      participating_bands: [{ id: 75 }, { id: 226 }],
    };

    const [merged] = deduplicateConcerts([supportListing, headlineShow]);

    expect(merged.id).toBe(12818);
    expect(merged.name).toBe('Dance Gavin Dance');
    expect(merged.venue).toBe('Galvanizers SWG3');
    expect(merged.participating_bands.map((b) => b.id).sort((a, b) => a - b)).toEqual([75, 226]);
  });

  it('still keeps the first record when neither name is a fallback', () => {
    const first = {
      id: 1, name: 'Opening Act', venue: 'Zenith', city: 'Paris',
      concert_date: '2026-09-10T18:00:00Z', participating_bands: [{ id: 1 }],
    };
    const second = {
      id: 2, name: 'Headline Show', venue: 'Zenith Annex', city: 'Paris',
      concert_date: '2026-09-10T20:00:00Z', participating_bands: [{ id: 1 }, { id: 2 }],
    };

    expect(deduplicateConcerts([first, second])[0].id).toBe(1);
  });
});

describe('checkDuplicateConcert and a second night at the same venue', () => {
  // A stand-in for the Prisma transaction: findMany supplies the candidate rows,
  // and the merge writes are recorded rather than performed.
  const txWith = (rows) => ({
    concert: { findMany: async () => rows, update: async () => ({}) },
    concertBandReference: { findMany: async () => [], createMany: async () => ({}) },
  });

  const existing = (over = {}) => ({
    id: 1,
    venue: 'Fållan',
    city: 'Johanneshov',
    latitude: '59.2964153',
    longitude: '18.0755919',
    concert_date: new Date('2026-11-27T19:00:00Z'),
    name: 'THROWN @ Fållan',
    source: 'bandsintown',
    festival: false,
    bands: [{ band: 93 }],
    ...over,
  });

  const incoming = (over = {}) => ({
    venue: 'Fållan',
    city: 'Johanneshov',
    latitude: '59.2964153',
    longitude: '18.0755919',
    concert_date: '2026-11-28T19:00:00Z',
    name: 'THROWN @ Fållan',
    source: 'bandsintown',
    festival: false,
    ...over,
  });

  it('treats the next night at the same venue from the same source as a new concert', async () => {
    const { isDuplicate } = await checkDuplicateConcert({
      concert: incoming(),
      bandIds: [93],
      tx: txWith([existing()]),
    });
    expect(isDuplicate).toBe(false);
  });

  it('still merges the same show when two sources date it a day apart', async () => {
    // This is what the day-apart window was for: one show, two sources, a date
    // that slipped over midnight. Different sources, so it must still collapse.
    const { isDuplicate } = await checkDuplicateConcert({
      concert: incoming({ source: 'songkick' }),
      bandIds: [93],
      tx: txWith([existing()]),
    });
    expect(isDuplicate).toBe(true);
  });

  it('still merges the same show reported twice on the same day', async () => {
    const { isDuplicate } = await checkDuplicateConcert({
      concert: incoming({ concert_date: '2026-11-27T20:00:00Z' }),
      bandIds: [93],
      tx: txWith([existing()]),
    });
    expect(isDuplicate).toBe(true);
  });

  it('still merges the days of a multi-day festival from one source', async () => {
    const { isDuplicate } = await checkDuplicateConcert({
      concert: incoming({ festival: true, name: 'Resurrection Fest 2026', venue: 'Campo de Fútbol Celeiro' }),
      bandIds: [93],
      tx: txWith([existing({ festival: true, name: 'Resurrection Fest 2026', venue: 'Campo de Fútbol Celeiro' })]),
    });
    expect(isDuplicate).toBe(true);
  });

  // THO-649: across sources the name rule reached NAMED_DAYS, so a Sunday only
  // the other source listed was folded into the stored Friday.
  it('keeps a night two days on when only the other source has the first', async () => {
    const { isDuplicate } = await checkDuplicateConcert({
      concert: incoming({ source: 'songkick', concert_date: '2026-11-29T19:00:00Z' }),
      bandIds: [93],
      tx: txWith([existing()]),
    });
    expect(isDuplicate).toBe(false);
  });

  // THO-649: the response fold matched "Band @ Venue" across a week and hid a
  // second night ingest had stored on purpose.
  const tho649Night = (id, date, source = 'bandsintown') => ({
    id, name: 'THROWN @ Fållan', venue: 'Fållan', city: 'Johanneshov',
    latitude: '59.2964153', longitude: '18.0755919', concert_date: date, source, festival: false,
    participating_bands: [{ id: 93, name: 'THROWN' }],
  });

  it('shows both stored nights of a two-night run', () => {
    expect(deduplicateConcerts([
      tho649Night(1, '2026-11-27T19:00:00Z'), tho649Night(2, '2026-11-28T19:00:00Z'),
    ])).toHaveLength(2);
  });

  it('shows both nights of a run with a night off, across sources', () => {
    expect(deduplicateConcerts([
      tho649Night(1, '2026-11-27T19:00:00Z', 'songkick'), tho649Night(2, '2026-11-29T19:00:00Z'),
    ])).toHaveLength(2);
  });

  it('still folds two sources dating one show a day apart', () => {
    expect(deduplicateConcerts([
      tho649Night(1, '2026-11-27T19:00:00Z', 'songkick'), tho649Night(2, '2026-11-28T19:00:00Z'),
    ])).toHaveLength(1);
  });
});

describe('checkDuplicateConcert and what the tickets are doing', () => {
  // A festival is one stored row that each act's scrape merges into. The
  // ticket fields used to ride along with the band count, so the scrape that
  // saw "on sale 9 Oct" only recorded it when it also had the longer bill.
  const stored = {
    id: 55, name: 'Copenhell 2027', venue: 'Refshaleøen', city: 'Copenhagen', country: 'DK',
    concert_date: new Date('2027-06-17T00:00:00Z'), latitude: '55.69', longitude: '12.61',
    festival: true, source: 'songkick', on_sale: true, sold_out: false, ticket_sale_start: null,
    bands: [{ band: 1, band_rel: { name: 'Opeth' } }, { band: 2, band_rel: { name: 'Gojira' } }],
  };
  const incoming = (over) => ({
    name: 'Copenhell 2027', venue: 'Refshaleøen', city: 'Copenhagen', country: 'DK',
    concert_date: '2027-06-17T00:00:00Z', latitude: '55.69', longitude: '12.61', festival: true,
    source: 'songkick', ...over,
  });
  const written = (tx) => tx.concert.update.mock.calls.map(([{ data }]) => data);

  const fakeTx = () => ({
    concert: { findMany: vi.fn(async () => [stored]), update: vi.fn(async () => ({})) },
    concertBandReference: { findMany: vi.fn(async () => []), createMany: vi.fn(async () => ({})) },
  });

  it('records a sell-out found by a scrape with a shorter bill', async () => {
    const tx = fakeTx();

    await checkDuplicateConcert({ concert: incoming({ sold_out: true, on_sale: false }), bandIds: [1], tx });

    expect(written(tx)[0]).toMatchObject({ sold_out: true, on_sale: false });
  });

  it('records the day a sale opens, from the one scrape that saw it', async () => {
    const tx = fakeTx();

    await checkDuplicateConcert({
      concert: incoming({ on_sale: false, sold_out: false, ticket_sale_start: '2099-10-09' }), bandIds: [1], tx,
    });

    expect(written(tx)[0]).toMatchObject({ ticket_sale_start: new Date('2099-10-09T00:00:00Z'), on_sale: false });
  });

  it('writes nothing at all when there is no news of any kind', async () => {
    const tx = fakeTx();

    await checkDuplicateConcert({ concert: incoming({ on_sale: true, sold_out: false }), bandIds: [1], tx });

    expect(tx.concert.update).not.toHaveBeenCalled();
  });
});

describe('checkDuplicateConcert and the bill it merges in', () => {
  // The lineup used to ride along with the band count, like the ticket fields
  // above: a scrape that named a new act went unstored unless it also happened
  // to have more of those acts matched to a Band row. A festival's new acts
  // mostly have no Band row, so the bill a follower's alert reads never moved.
  const stored = (metadata) => ({
    id: 55, name: 'Copenhell 2027', venue: 'Refshaleøen', city: 'Copenhagen', country: 'DK',
    concert_date: new Date('2027-06-17T00:00:00Z'), latitude: '55.69', longitude: '12.61',
    festival: true, source: 'songkick', on_sale: true, sold_out: false, ticket_sale_start: null,
    metadata,
    bands: [{ band: 1, band_rel: { name: 'Opeth' } }, { band: 2, band_rel: { name: 'Gojira' } }],
  });
  const incoming = (metadata) => ({
    name: 'Copenhell 2027', venue: 'Refshaleøen', city: 'Copenhagen', country: 'DK',
    concert_date: '2027-06-17T00:00:00Z', latitude: '55.69', longitude: '12.61', festival: true,
    source: 'songkick', on_sale: true, sold_out: false, metadata,
  });
  const fakeTx = (row) => ({
    concert: { findMany: vi.fn(async () => [row]), update: vi.fn(async () => ({})) },
    concertBandReference: { findMany: vi.fn(async () => []), createMany: vi.fn(async () => ({})) },
  });
  const written = (tx) => tx.concert.update.mock.calls.map(([{ data }]) => data);

  it('stores an act joining the bill though it has no Band row to count', async () => {
    const tx = fakeTx(stored('["Opeth","Gojira"]'));

    // One band id: fewer than the two the row already has, so nothing here
    // wins on the old count.
    await checkDuplicateConcert({ concert: incoming('["Opeth","Gojira","Alcest"]'), bandIds: [1], tx });

    expect(written(tx)[0]).toMatchObject({ metadata: '["Opeth","Gojira","Alcest"]' });
  });

  it('keeps the longer bill when the scrape with more linked bands saw less of it', async () => {
    // And writes nothing at all for it: a scrape with more bands than the row
    // used to rewrite the row's date, link and flag on that alone.
    const tx = fakeTx(stored('["Opeth","Gojira","Alcest","Mgla"]'));

    await checkDuplicateConcert({ concert: incoming('["Opeth"]'), bandIds: [1, 2, 3], tx });

    expect(tx.concert.update).not.toHaveBeenCalled();
  });

  it('cleans the scrape before storing it, as every other writer does', async () => {
    const tx = fakeTx(stored(null));

    await checkDuplicateConcert({ concert: incoming('["Counterparts266K Followers"]'), bandIds: [1], tx });

    expect(written(tx)[0]).toMatchObject({ metadata: '["Counterparts"]' });
  });

  it('writes nothing for the same bill spelled differently', async () => {
    const tx = fakeTx(stored('["Architects"]'));

    await checkDuplicateConcert({ concert: incoming('["Architects (UK)"]'), bandIds: [1], tx });

    expect(tx.concert.update).not.toHaveBeenCalled();
  });
});

describe('checkDuplicateConcert upgrading a festival flag it can only see from outside', () => {
  // The stage rows arrive flagged festival: false — Bandsintown's per-band
  // page lists too few acts for the scraper's own rule to fire — so the flag
  // has to be corrected from what the surrounding rows add up to, and written
  // back to those rows too, since none of them can ever work it out alone.
  const txWith = (rows) => {
    const updateMany = vi.fn(async () => ({}));
    return {
      tx: {
        concert: { findMany: async () => rows, update: async () => ({}), updateMany },
        concertBandReference: { findMany: async () => [], createMany: async () => ({}) },
      },
      updateMany,
    };
  };

  const dayOne = {
    id: 1,
    venue: 'South Stage',
    city: 'Dessel',
    concert_date: new Date('2025-06-20T00:00:00Z'),
    name: 'Poppy @ Graspop Metal Meeting 2025',
    source: 'bandsintown',
    festival: false,
    bands: [{ band: 2 }],
  };

  const dayTwo = {
    venue: 'Jupiler Stage',
    city: 'Dessel',
    concert_date: '2025-06-21T00:00:00Z',
    name: 'Slipknot @ Graspop Metal Meeting 2025',
    source: 'bandsintown',
    festival: false,
  };

  it('flags the incoming concert once the days under one event name add up', async () => {
    const concert = { ...dayTwo };
    const { tx } = txWith([dayOne]);
    await checkDuplicateConcert({ concert, bandIds: [3], tx });
    expect(concert.festival).toBe(true);
  });

  it('writes the flag back to the stored rows that could not see it either', async () => {
    const { tx, updateMany } = txWith([dayOne]);
    await checkDuplicateConcert({ concert: { ...dayTwo }, bandIds: [3], tx });
    expect(updateMany).toHaveBeenCalledWith({ where: { id: { in: [1] } }, data: { festival: true } });
  });

  it('leaves an ordinary two-night run alone', async () => {
    const concert = { venue: 'Fållan', city: 'Johanneshov', concert_date: '2026-11-28T19:00:00Z', name: 'THROWN @ Fållan', source: 'bandsintown', festival: false };
    const { tx, updateMany } = txWith([{
      id: 9, venue: 'Fållan', city: 'Johanneshov', concert_date: new Date('2026-11-27T19:00:00Z'), name: 'THROWN @ Fållan', source: 'bandsintown', festival: false, bands: [{ band: 93 }],
    }]);
    await checkDuplicateConcert({ concert, bandIds: [93], tx });
    expect(concert.festival).toBe(false);
    expect(updateMany).not.toHaveBeenCalled();
  });
});

describe('deduplicateConcerts — adopting a time from a duplicate', () => {
  // Two sources describing the same gig. Songkick is scraped first and so
  // becomes the base, but 182 of its rows carry no time at all.
  const pair = (baseDate, incomingDate, over = {}) => ([
    {
      name: 'THROWN @ Fållan', venue: 'Fållan', city: 'Stockholm',
      source: 'songkick', concert_date: baseDate,
      participating_bands: [{ id: 1 }],
    },
    {
      name: 'thrown official @ Fållan', venue: 'Fållan', city: 'Stockholm',
      source: 'bandsintown', concert_date: incomingDate,
      participating_bands: [{ id: 1 }],
      ...over,
    },
  ]);

  it('takes the duplicate\'s time when the base has none', () => {
    // Without this the 19:00 is thrown away and the gig stays an all-day event
    // purely because of which scraper happened to run first.
    const [merged] = deduplicateConcerts(pair('2026-11-27T00:00:00Z', '2026-11-27T19:00:00Z'));
    expect(new Date(merged.concert_date).toISOString()).toBe('2026-11-27T19:00:00.000Z');
  });

  it('takes the source along with the time, so the two cannot disagree', () => {
    // A Bandsintown time is a wall clock; a Songkick time is a real instant.
    // Keeping source: 'songkick' on a row now holding a Bandsintown time would
    // make the calendar read it as UTC and render the gig hours out.
    const [merged] = deduplicateConcerts(pair('2026-11-27T00:00:00Z', '2026-11-27T19:00:00Z'));
    expect(merged.source).toBe('bandsintown');
  });

  it('keeps the base time when it already has one', () => {
    const [merged] = deduplicateConcerts(pair('2026-11-27T18:00:00Z', '2026-11-27T19:00:00Z'));
    expect(new Date(merged.concert_date).toISOString()).toBe('2026-11-27T18:00:00.000Z');
    expect(merged.source).toBe('songkick');
  });

  it('leaves the day alone when neither side has a time', () => {
    const [merged] = deduplicateConcerts(pair('2026-11-27T00:00:00Z', '2026-11-27T00:00:00Z'));
    expect(new Date(merged.concert_date).toISOString()).toBe('2026-11-27T00:00:00.000Z');
    expect(merged.source).toBe('songkick');
  });

  it('still merges the lineups when it adopts a time', () => {
    // The time is extra behaviour, not a replacement for what merging already
    // did.
    const [merged] = deduplicateConcerts(pair('2026-11-27T00:00:00Z', '2026-11-27T19:00:00Z', {
      participating_bands: [{ id: 1 }, { id: 2 }],
    }));
    expect(merged.participating_bands.map((b) => b.id).sort()).toEqual([1, 2]);
  });
});

describe('checkDuplicateConcert and one venue name in two cities', () => {
  // A venue brand with a room in each city — "Zenith", "O2 Academy" — used to
  // be matched on its name alone, with nothing asking whether the two rows were
  // anywhere near each other. A tour playing two of them on consecutive nights
  // lost one of the two concerts.
  const tx = (rows) => ({
    concert: { findMany: async () => rows, update: async () => ({}), updateMany: async () => ({}) },
    concertBandReference: { findMany: async () => [], createMany: async () => ({}) },
  });

  // No names on either row, so this is the venue rule and nothing else, and
  // the two sources differ: one source listing two days is a second night,
  // which is a rule of its own.
  const zenith = (over) => ({ name: null, venue: 'Zenith', festival: false, ...over });
  const paris = {
    id: 1, city: 'Paris', latitude: '48.8936', longitude: '2.3930', source: 'songkick',
    concert_date: new Date('2026-03-10T19:00:00Z'), bands: [{ band: 5 }],
  };

  it('keeps two nights of one tour at that name, 280km apart', async () => {
    const { isDuplicate } = await checkDuplicateConcert({
      concert: zenith({
        city: 'Nancy', latitude: '48.6921', longitude: '6.1844', source: 'bandsintown',
        concert_date: '2026-03-11T19:00:00Z',
      }),
      bandIds: [5],
      tx: tx([zenith(paris)]),
    });
    expect(isDuplicate).toBe(false);
  });

  it('still merges two sources\' reports of one night at that venue', async () => {
    const { isDuplicate, existingConcert } = await checkDuplicateConcert({
      concert: zenith({
        city: 'Paris', latitude: '48.8936', longitude: '2.3930', source: 'bandsintown',
        concert_date: '2026-03-10T20:00:00Z',
      }),
      bandIds: [5],
      tx: tx([zenith(paris)]),
    });
    expect(isDuplicate).toBe(true);
    expect(existingConcert.id).toBe(1);
  });

  it('merges into the fullest bill rather than the first row the query returned', async () => {
    // Postgres returns these in no particular order, and the first match won.
    const row = (id, bands) => zenith({
      id, city: 'Paris', latitude: '48.8936', longitude: '2.3930', source: 'songkick',
      concert_date: new Date('2026-03-10T19:00:00Z'), bands,
    });
    const { existingConcert } = await checkDuplicateConcert({
      concert: zenith({
        city: 'Paris', latitude: '48.8936', longitude: '2.3930', source: 'bandsintown',
        concert_date: '2026-03-10T19:00:00Z',
      }),
      bandIds: [5],
      tx: tx([row(2, [{ band: 5 }]), row(9, [{ band: 5 }, { band: 6 }, { band: 7 }])]),
    });
    expect(existingConcert.id).toBe(9);
  });
});

describe('mergedFields', () => {
  const stored = (over = {}) => ({
    id: 1, name: 'Copenhell 2027', venue: 'Refshaleøen', city: 'Copenhagen',
    concert_date: new Date('2027-06-17T00:00:00Z'), source: 'songkick', url: null,
    festival: false, on_sale: false, sold_out: false, ticket_sale_start: null, metadata: null,
    price_min: null, price_max: null, price_currency: null, ...over,
  });
  const scrape = (over = {}) => ({
    name: 'Copenhell 2027', concert_date: '2027-06-17T00:00:00Z', source: 'songkick', ...over,
  });

  it('writes nothing when the scrape has nothing new to say', () => {
    expect(mergedFields(stored(), scrape())).toEqual({});
  });

  it('keeps the stored name when both are the scraper\'s fallback', () => {
    // Each act's own page is titled "<act> @ <festival>", so the row was
    // renamed after whichever of them was scraped last, every sync.
    expect(mergedFields(stored({ name: 'Opeth @ Copenhell' }), scrape({ name: 'Gojira @ Copenhell' }))).toEqual({});
  });

  it('takes a real event name over a fallback', () => {
    expect(mergedFields(stored({ name: 'Opeth @ Copenhell' }), scrape({ name: 'Copenhell 2027' })))
      .toEqual({ name: 'Copenhell 2027' });
  });

  it('raises the festival flag however short the scrape\'s bill, and never lowers it', () => {
    // The flag used to ride along with the band count, so a festival the
    // cluster check had just recognised stayed unflagged on the stored row
    // unless that same scrape also had more bands than it.
    expect(mergedFields(stored(), scrape({ festival: true }))).toEqual({ festival: true });
    expect(mergedFields(stored({ festival: true }), scrape({ festival: false }))).toEqual({});
  });

  it('fills in a missing start time, with the source and link that time belongs to', () => {
    // `source` is what says whether a stored time is a real instant or a wall
    // clock, so a time read under the wrong one renders hours out.
    expect(mergedFields(stored(), scrape({
      concert_date: '2027-06-17T19:00:00Z', source: 'bandsintown', url: 'https://bandsintown.test/e/1',
    }))).toEqual({
      concert_date: new Date('2027-06-17T19:00:00Z'),
      source: 'bandsintown',
      url: 'https://bandsintown.test/e/1',
      // Both sites still listed it: `source` moved, `sources` only grew.
      sources: ['songkick', 'bandsintown'],
    });
  });

  it('keeps the time it has, and never moves the day', () => {
    // Two sources dating one show a day apart is why the windows reach across
    // days at all; it is not a reason to move the show.
    const row = stored({ concert_date: new Date('2027-06-17T19:00:00Z') });
    expect(mergedFields(row, scrape({ concert_date: '2027-06-17T20:00:00Z' }))).toEqual({});
    expect(mergedFields(row, scrape({ concert_date: '2027-06-18T20:00:00Z' }))).toEqual({});
  });

  it('lets any source fill a price in, and only the row\'s own change one', () => {
    // Both sources scrape the same show twice a day, and a price each of them
    // quotes differently would otherwise be rewritten back and forth for good.
    // Both sources already listed, so the answer is only about the price.
    const both = { sources: ['songkick', 'bandsintown'] };
    expect(mergedFields(stored(both), scrape({ source: 'bandsintown', price_min: 280, price_currency: 'EUR' })))
      .toEqual({ price_min: 280, price_currency: 'EUR' });
    expect(mergedFields(stored({ ...both, price_min: 280 }), scrape({ source: 'bandsintown', price_min: 410 })))
      .toEqual({});
    expect(mergedFields(stored({ price_min: 280 }), scrape({ price_min: 410 })))
      .toEqual({ price_min: 410 });
  });
});

describe('deduplicateConcerts folding rather than dropping', () => {
  const row = (over) => ({
    name: 'Copenhell 2027', venue: 'Refshaleøen', city: 'Copenhagen',
    latitude: '55.69', longitude: '12.61', concert_date: '2027-06-17T18:00:00Z',
    participating_bands: [], ...over,
  });

  it('keeps a band only the dropped row was linked to', () => {
    // Two sources' rows for one festival, each linked to the one band whose
    // page it was scraped from. The duplicate was dropped whole, and with it
    // the only record that the other band plays this show at all.
    const merged = deduplicateConcerts([
      row({ id: 1, participating_bands: [{ id: 1 }] }),
      row({ id: 2, participating_bands: [{ id: 2 }] }),
    ]);

    expect(merged).toHaveLength(1);
    expect(merged[0].participating_bands.map((b) => b.id)).toEqual([1, 2]);
  });

  it('folds the bills of both rows together', () => {
    const merged = deduplicateConcerts([
      row({ id: 1, metadata: '["Opeth","Gojira"]' }),
      row({ id: 2, metadata: '["Gojira","Alcest"]' }),
    ]);

    expect(JSON.parse(merged[0].metadata)).toEqual(['Opeth', 'Gojira', 'Alcest']);
  });

  it('survives a metadata column holding something that is not a bill', () => {
    // metadata is free-form text and older rows hold other things in it.
    // Spreading one of those threw a TypeError out of the wishlist read, for
    // every wishlist holding such a row. The support act's own listing beside
    // its headline show, which is the shape that reaches the merge.
    const merged = deduplicateConcerts([
      {
        id: 1, name: 'As December Falls @ SWG3 Garden', venue: 'SWG3 Garden', city: 'Glasgow',
        concert_date: '2026-09-08T17:00:00Z', metadata: '{"note":"moved indoors"}',
        participating_bands: [{ id: 226 }],
      },
      {
        id: 2, name: 'Dance Gavin Dance', venue: 'Galvanizers SWG3', city: 'Glasgow',
        concert_date: '2026-09-08T19:00:00Z', metadata: '["Opeth"]',
        participating_bands: [{ id: 75 }, { id: 226 }],
      },
    ]);

    expect(merged).toHaveLength(1);
    expect(JSON.parse(merged[0].metadata)).toEqual(['Opeth']);
  });
});

describe('which sources listed a show (THO-775)', () => {
  const tho775SkRow = (over = {}) => ({
    id: 77, name: 'Opeth @ Zenith', venue: 'Zenith', city: 'Munich', country: 'DE',
    concert_date: new Date('2027-03-04T00:00:00Z'), latitude: '48.17', longitude: '11.56',
    festival: false, source: 'songkick', sources: ['songkick'], url: null, metadata: null,
    on_sale: false, sold_out: false, ticket_sale_start: null,
    price_min: null, price_max: null, price_currency: null, notify_pending: false,
    bands: [{ band: 1, band_rel: { name: 'Opeth' } }], ...over,
  });
  const tho775BitPayload = (over = {}) => ({
    name: 'Opeth @ Zenith', venue: 'Zenith', city: 'Munich', country: 'DE',
    concert_date: '2027-03-04T00:00:00Z', latitude: '48.17', longitude: '11.56',
    source: 'bandsintown', bands: ['Opeth'], ...over,
  });

  it('adds a second source to a stored row without touching which source dates it', () => {
    const data = mergedFields(tho775SkRow(), tho775BitPayload());
    expect(data.sources).toEqual(['songkick', 'bandsintown']);
    // Midnight against midnight adopts no time, so the date is still read as
    // Songkick's.
    expect(data).not.toHaveProperty('source');
  });

  it('writes no sources when the incoming source is already listed', () => {
    // The !== in mergedFields calls every array changed; written through it,
    // each sync would rewrite every row it touched.
    expect(mergedFields(tho775SkRow({ sources: ['songkick', 'bandsintown'] }), tho775BitPayload()))
      .not.toHaveProperty('sources');
    expect(mergedFields(tho775SkRow(), tho775BitPayload({ source: null }))).not.toHaveProperty('sources');
  });

  it('fills in sources for a row stored before the column, from its source', () => {
    // The backfill gave such rows [source], but one written by an old image
    // between migration and deploy has [] beside a source.
    expect(mergedFields(tho775SkRow({ sources: [] }), tho775BitPayload()).sources)
      .toEqual(['songkick', 'bandsintown']);
    expect(mergedFields(tho775SkRow({ sources: [] }), tho775BitPayload({ source: 'songkick' })))
      .not.toHaveProperty('sources');
  });

  it("gives a folded payload entry both sources and keeps the survivor's source", () => {
    const [survivor] = deduplicateByCoords([
      tho775BitPayload({ source: 'songkick', bands: ['Opeth', 'Gojira'] }),
      tho775BitPayload(),
    ]);
    expect(survivor.source).toBe('songkick');
    expect(survivor.sources).toEqual(['songkick', 'bandsintown']);
  });

  it('checkDuplicateConcert writes the merged sources to the stored row', async () => {
    const tx = {
      concert: { findMany: vi.fn(async () => [tho775SkRow()]), update: vi.fn(async () => ({})) },
      concertBandReference: { findMany: vi.fn(async () => [{ band: 1 }]), createMany: vi.fn(async () => ({})) },
    };

    const { isDuplicate, merged } = await checkDuplicateConcert({ concert: tho775BitPayload(), bandIds: [1], tx });

    expect(isDuplicate).toBe(true);
    expect(merged.sources).toEqual(['songkick', 'bandsintown']);
    expect(tx.concert.update).toHaveBeenCalledWith({
      where: { id: 77 }, data: expect.objectContaining({ sources: ['songkick', 'bandsintown'] }),
    });
  });
});

describe('deduplicateConcerts and one night linked to different acts (THO-1359)', () => {
  const manchester = (over) => ({
    name: 'Northlane', venue: 'O2 Ritz', city: 'Manchester', latitude: '53.474', longitude: '-2.241',
    concert_date: '2027-04-22T19:00:00Z', festival: false, metadata: null, ...over,
  });
  const vanaOnly = manchester({ id: 1, venue: 'Academy 2', participating_bands: [{ id: 2, name: 'Vana' }] });
  const theRest = manchester({ id: 2, participating_bands: [{ id: 1, name: 'Northlane' }, { id: 3, name: 'Cenobia' }] });

  it('folds them when one is titled after an act on the other', () => {
    const merged = deduplicateConcerts([vanaOnly, theRest]);

    expect(merged).toHaveLength(1);
    expect(merged[0].participating_bands.map((b) => b.name)).toEqual(['Vana', 'Northlane', 'Cenobia']);
  });

  it("folds them when one's lineup names a band linked to the other", () => {
    expect(deduplicateConcerts([
      { ...vanaOnly, name: 'Vana @ Academy 2' },
      { ...theRest, name: 'Metalcore Night', metadata: '["Northlane","Vana"]' },
    ])).toHaveLength(1);
  });

  it('keeps two shows a promoter puts on in one city on one night', () => {
    const promoted = '["Winiary Bookings"]';
    expect(deduplicateConcerts([
      { ...vanaOnly, name: 'Vana', metadata: promoted },
      { ...theRest, metadata: promoted },
    ])).toHaveLength(2);
  });

  it('keeps what only the folded row knew: its source, and that it sold out', () => {
    const [merged] = deduplicateConcerts([
      { ...theRest, source: 'bandsintown', sources: ['bandsintown'], sold_out: false, on_sale: true },
      { ...vanaOnly, source: 'songkick', sources: [], sold_out: true, on_sale: false },
    ]);

    expect(merged).toMatchObject({ sources: ['bandsintown', 'songkick'], sold_out: true, on_sale: false });
  });

  it('keeps two nights in one room titled after the band', () => {
    expect(deduplicateConcerts([
      theRest, { ...theRest, id: 3, source: 'bandsintown', concert_date: '2027-04-23T19:00:00Z' },
      { ...theRest, id: 4, concert_date: '2027-04-25T19:00:00Z' },
    ].map((row) => ({ ...row, source: 'bandsintown' })))).toHaveLength(3);
  });

  it('does not carry sold out from one festival day to another', () => {
    const day = (id, date, sold_out) => ({
      ...theRest, id, name: 'Big Fest', festival: true, concert_date: date, sold_out, on_sale: !sold_out,
    });
    const [merged] = deduplicateConcerts([day(1, '2027-06-19T12:00:00Z', false), day(2, '2027-06-18T12:00:00Z', true)]);

    expect(merged).toMatchObject({ id: 1, sold_out: false, on_sale: true });
  });

  it('folds three rows of one night whatever order they come in', () => {
    const cenobiaOnly = manchester({ id: 3, venue: 'Gorilla', name: 'Cenobia', participating_bands: [{ id: 3, name: 'Cenobia' }] });
    const vanaRow = { ...vanaOnly, name: 'Vana' };
    const fullBill = { ...theRest, participating_bands: [{ id: 1, name: 'Northlane' }], metadata: '["Northlane","Vana","Cenobia"]' };
    for (const order of [[vanaRow, cenobiaOnly, fullBill], [fullBill, vanaRow, cenobiaOnly], [vanaRow, fullBill, cenobiaOnly]]) {
      const merged = deduplicateConcerts(order);
      expect(merged).toHaveLength(1);
      expect(merged[0].participating_bands.map((b) => b.name).sort()).toEqual(['Cenobia', 'Northlane', 'Vana']);
    }
  });

  it('keeps both nights of a run that two sources list, in any order', () => {
    const run = (id, day, source) => ({ ...theRest, id, name: 'Northlane @ O2 Ritz', source, concert_date: `2027-04-${day}T19:00:00Z` });
    const ordersOf = (rows) => (rows.length < 2 ? [rows]
      : rows.flatMap((row, i) => ordersOf(rows.filter((_, j) => j !== i)).map((rest) => [row, ...rest])));
    const both = [run(1, 22, 'bandsintown'), run(2, 23, 'bandsintown'), run(3, 22, 'songkick'), run(4, 23, 'songkick')];

    for (const rows of [both, both.slice(0, 3)]) {
      for (const order of ordersOf(rows)) {
        const days = deduplicateConcerts(order).map((c) => c.concert_date.slice(8, 10)).sort();
        expect(days).toEqual(['22', '23']);
      }
    }
  });

  it('still folds the days of a festival that one source lists', () => {
    const day = (id, date) => ({ ...theRest, id, name: 'Big Fest', festival: true, source: 'bandsintown', concert_date: date });
    expect(deduplicateConcerts([
      day(1, '2027-06-18T12:00:00Z'), day(2, '2027-06-19T12:00:00Z'), day(3, '2027-06-20T12:00:00Z'),
    ])).toHaveLength(1);
  });

  it('does not join two nights through a listing that could be either', () => {
    const played = (id, day, source) => ({ ...theRest, id, source, concert_date: `2027-04-${day}T19:00:00Z` });
    const kept = deduplicateConcerts([played(1, 22, 'bandsintown'), played(2, 24, 'bandsintown'), played(3, 23, 'songkick')]);

    expect(kept.map((c) => c.id)).toEqual([1, 2]);
  });

  it('folds two rows with nothing in common once a third shows they are one night', () => {
    const [merged, ...others] = deduplicateConcerts([
      { ...vanaOnly, name: 'Vana' },
      { ...theRest, name: 'Metal Night', participating_bands: [{ id: 3, name: 'Cenobia' }], metadata: '["Northlane","Cenobia"]' },
      { ...vanaOnly, id: 3, venue: 'Gorilla' },
    ]);

    expect(others).toEqual([]);
    expect(merged.participating_bands.map((b) => b.name)).toEqual(['Vana', 'Cenobia']);
  });

  it('keeps the position, link and venue only one of the rows has, whichever comes first', () => {
    const unplaced = { ...vanaOnly, latitude: null, longitude: null, url: null, venue: '' };
    const placed = { ...theRest, url: 'https://tickets.example/2' };
    for (const order of [[unplaced, placed], [placed, unplaced]]) {
      const merged = deduplicateConcerts(order);
      expect(merged).toHaveLength(1);
      expect(merged[0]).toMatchObject({
        latitude: '53.474', longitude: '-2.241', url: 'https://tickets.example/2', venue: 'O2 Ritz',
      });
    }
  });

  it("keeps the kept row's own position and link when both rows have them", () => {
    const merged = deduplicateConcerts([
      { ...theRest, url: 'https://tickets.example/1' },
      { ...vanaOnly, latitude: '53.480', longitude: '-2.250', url: 'https://tickets.example/2' },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      venue: 'O2 Ritz', latitude: '53.474', longitude: '-2.241', url: 'https://tickets.example/1',
    });
  });

  it('takes the position of the other row when its own cannot be read', () => {
    const [merged] = deduplicateConcerts([{ ...vanaOnly, latitude: 'N/A', longitude: 'N/A' }, theRest]);
    expect([merged.latitude, merged.longitude]).toEqual(['53.474', '-2.241']);
  });

  it('never makes a position out of two rows', () => {
    const [merged] = deduplicateConcerts([{ ...vanaOnly, latitude: '53.4', longitude: null }, theRest]);
    expect([merged.latitude, merged.longitude]).toEqual(['53.474', '-2.241']);
  });

  it('reads the band a longer title opens with', () => {
    const titles = [
      'Northlane - Mirror Tour', 'Northlane: EU/UK 2027', 'Northlane @ Academy 2', 'Northlane at Academy 2', 'Northlane At Academy 2',
      'Northlane – Mirror Tour',
    ];
    for (const name of titles) {
      expect(deduplicateConcerts([{ ...vanaOnly, name }, theRest])).toHaveLength(1);
      expect(deduplicateConcerts([{ ...theRest, name }, { ...vanaOnly, name }])).toHaveLength(1);
    }
  });

  it('does not take a title that only starts with the same word, or with a promoter, for the band', () => {
    expect(deduplicateConcerts([{ ...vanaOnly, name: 'Northlane Tribute Night' }, theRest])).toHaveLength(2);
    expect(deduplicateConcerts([
      { ...vanaOnly, name: 'Live Nation: Vana' }, { ...theRest, metadata: '["Northlane","Live Nation"]' },
    ])).toHaveLength(2);
  });

  it('goes on past the rows it has already folded', () => {
    const opeth = manchester({ id: 9, name: 'Opeth', venue: 'Apollo', participating_bands: [{ id: 9, name: 'Opeth' }] });
    const fullBill = { ...theRest, participating_bands: [{ id: 1, name: 'Northlane' }], metadata: '["Vana","Cenobia"]' };
    const cenobiaOnly = manchester({ id: 3, venue: 'Gorilla', name: 'Cenobia', participating_bands: [{ id: 3, name: 'Cenobia' }] });

    expect(deduplicateConcerts([{ ...vanaOnly, name: 'Vana' }, cenobiaOnly, fullBill, opeth])).toHaveLength(2);
  });
});

describe('checkDuplicateConcert and one night linked to different acts (THO-1361)', () => {
  const txTho1361 = (rows) => ({
    concert: { findMany: async () => rows, update: async () => ({}), updateMany: async () => ({}) },
    concertBandReference: { findMany: async () => [], createMany: async () => ({}) },
  });
  // Different rooms and titles, so no rule but the one under test can match.
  const storedVana = (over) => ({
    id: 1, name: 'Vana @ Academy 2', venue: 'Academy 2', city: 'Manchester', latitude: '53.474', longitude: '-2.241',
    concert_date: new Date('2027-04-22T19:00:00Z'), festival: false, source: 'bandsintown', metadata: '["Vana"]',
    bands: [{ band: 2, band_rel: { name: 'Vana' } }], ...over,
  });
  const incomingNorthlane = (over) => ({
    name: 'Northlane', venue: 'O2 Ritz', city: 'Manchester', latitude: '53.474', longitude: '-2.241',
    concert_date: '2027-04-22T18:00:00Z', festival: false, source: 'bandsintown',
    metadata: '["Northlane","Vana","Cenobia"]', ...over,
  });
  const check = (concert, row) => checkDuplicateConcert({
    concert, bandIds: [1, 3], bandNames: ['Northlane', 'Cenobia'], tx: txTho1361([row]),
  });

  it("merges when the incoming lineup names the stored row's band", async () => {
    const { isDuplicate, linked } = await check(incomingNorthlane(), storedVana());
    expect(isDuplicate).toBe(true);
    expect(linked).toEqual([1, 3]);
  });

  it("merges when the stored title is an act on the incoming bill", async () => {
    const { isDuplicate } = await check(
      incomingNorthlane({ name: 'Metalcore Night', metadata: null }), storedVana({ name: 'Northlane' }));
    expect(isDuplicate).toBe(true);
  });

  it('merges when the incoming title is a band linked to the stored row', async () => {
    const { isDuplicate } = await check(incomingNorthlane({ name: 'Vana', metadata: null }), storedVana());
    expect(isDuplicate).toBe(true);
  });

  it("merges a support's own listing into the stored full bill", async () => {
    const fullBill = {
      id: 1, name: 'Northlane', venue: 'O2 Ritz', city: 'Manchester', latitude: '53.474', longitude: '-2.241',
      concert_date: new Date('2027-04-22T18:00:00Z'), festival: false, source: 'bandsintown',
      metadata: '["Northlane","Vana"]', bands: [{ band: 1, band_rel: { name: 'Northlane' } }],
    };
    const support = { ...fullBill, id: undefined, name: 'Vana @ Academy 2', venue: 'Academy 2', metadata: '["Vana"]', concert_date: '2027-04-22T19:00:00Z' };
    const into = (row, concert) => checkDuplicateConcert({ concert, bandIds: [2], bandNames: ['Vana'], tx: txTho1361([row]) });

    expect((await into(fullBill, { ...support })).linked).toEqual([2]);
    // And by its title, when the stored lineup leaves it out.
    expect((await into({ ...fullBill, metadata: null }, { ...support, name: 'Northlane' })).isDuplicate).toBe(true);
    expect((await into({ ...fullBill, metadata: null }, { ...support })).isDuplicate).toBe(false);
  });

  it('keeps a show apart that is titled after a promoter, or that only opens with a band', async () => {
    const promoter = 'Winiary Bookings';
    expect((await check(
      incomingNorthlane({ name: promoter, metadata: `["${promoter}","Northlane"]` }),
      storedVana({ metadata: `["${promoter}","Vana"]` }),
    )).isDuplicate).toBe(false);
    expect((await check(
      incomingNorthlane({ name: 'Vana: A Tribute', metadata: null }), storedVana(),
    )).isDuplicate).toBe(false);
  });

  it('leaves a show that already merges to the row it merges into', async () => {
    const sameEvent = storedVana({ id: 1, name: 'Metalcore Night', venue: 'O2 Ritz', bands: [], metadata: null });
    const { existingConcert } = await checkDuplicateConcert({
      concert: incomingNorthlane({ name: 'Metalcore Night' }), bandIds: [1, 3], bandNames: ['Northlane', 'Cenobia'],
      tx: txTho1361([storedVana({ id: 2, name: 'Vana' }), sameEvent]),
    });
    expect(existingConcert.id).toBe(1);
  });

  it('links the whole known lineup when the act is all that joins them, and only then', async () => {
    const merge = (row) => checkDuplicateConcert({
      concert: incomingNorthlane(), bandIds: [1], bandNames: ['Northlane'], lineupIds: [1, 2, 3], tx: txTho1361([row]),
    });
    expect((await merge(storedVana())).linked).toEqual([1, 2, 3]);
    // Found by the room or by a shared band, as before.
    expect((await merge(storedVana({ venue: 'O2 Ritz' }))).linked).toEqual([1]);
    expect((await merge(storedVana({ bands: [{ band: 1, band_rel: { name: 'Northlane' } }] }))).linked).toEqual([1]);
  });

  it('keeps a title that says more in brackets apart', async () => {
    const titled = (name) => check(incomingNorthlane({ name, metadata: null }), storedVana());
    expect((await titled('Vana (A Tribute)')).isDuplicate).toBe(false);
    expect((await titled('Vana (Afterparty)')).isDuplicate).toBe(false);
    expect((await titled('Vana (DJ)')).isDuplicate).toBe(false);
    const stored = (name) => check(incomingNorthlane({ metadata: null }), storedVana({ name }));
    expect((await stored('Northlane (A Tribute)')).isDuplicate).toBe(false);
    expect((await stored('Northlane: A Tribute')).isDuplicate).toBe(false);
  });

  it('does not match a band named in symbols on an untitled show', async () => {
    const { isDuplicate } = await checkDuplicateConcert({
      concert: incomingNorthlane({ name: '???', metadata: null }), bandIds: [7], bandNames: ['!!!'],
      tx: txTho1361([storedVana({ name: null, metadata: null })]),
    });
    expect(isDuplicate).toBe(false);
  });

  it("does not take two bands' shows in one room for one event because the titles name the room", async () => {
    const inRoom = (name, over) => ({ ...storedVana({ name: `${name} @ The Fonda Theatre`, venue: 'The Fonda Theatre', metadata: null }), ...over });
    const opethOn = (day, source, over) => checkDuplicateConcert({
      concert: { ...inRoom('Opeth'), id: undefined, source, concert_date: `2027-04-${day}T19:00:00Z`, ...over },
      bandIds: [9], bandNames: ['Opeth'], tx: txTho1361([inRoom('Vana')]),
    });

    for (const source of ['bandsintown', 'songkick']) {
      for (const day of [23, 26]) expect((await opethOn(day, source)).isDuplicate).toBe(false);
      expect((await opethOn(22, source)).isDuplicate).toBe(true);
    }
    const longRoom = (name, over) => inRoom(name, { name: `${name} @ Kulturhuset Stadsteatern Studion`, venue: 'Kulturhuset Stadsteatern Studion', ...over });
    const nextDoor = (over, bandIds = [9]) => checkDuplicateConcert({
      concert: { ...longRoom('Opeth'), id: undefined, source: 'songkick', concert_date: '2027-04-23T19:00:00Z', ...over },
      bandIds, bandNames: ['Opeth'], tx: txTho1361([longRoom('Vana')]),
    });
    expect((await nextDoor()).isDuplicate).toBe(false);
    // Unless somebody is on both, when it is one show two sources date apart.
    expect((await nextDoor({ metadata: '["Opeth","Vana"]' })).isDuplicate).toBe(true);
    expect((await nextDoor({}, [2])).isDuplicate).toBe(true);
    // A festival's days still join, named for its grounds or for itself.
    expect((await opethOn(23, 'bandsintown', { festival: true })).isDuplicate).toBe(true);
    const graspop = (name) => inRoom(name, { name: `${name} @ Graspop Metal Meeting`, venue: 'Festivalpark Stenehei' });
    expect((await checkDuplicateConcert({
      concert: { ...graspop('Opeth'), id: undefined, concert_date: '2027-04-23T19:00:00Z' },
      bandIds: [9], bandNames: ['Opeth'], tx: txTho1361([graspop('Vana')]),
    })).isDuplicate).toBe(true);
    // Two stages on one day, which nothing else says are one event.
    expect((await checkDuplicateConcert({
      concert: { ...graspop('Opeth'), name: 'Opeth @ Graspop', id: undefined, venue: 'Marquee' },
      bandIds: [9], bandNames: ['Opeth'], tx: txTho1361([{ ...graspop('Vana'), name: 'Vana @ Graspop', venue: 'South Stage' }]),
    })).isDuplicate).toBe(true);
  });

  // Two listings titled "Band @ Room", or whatever they are given, in Manchester.
  const pairTho1361 = (first, second) => {
    const show = ({ band, title, venue = 'Fållan', city = 'Manchester', day = 22, source = 'bandsintown', lineup = [band], festival = false }) => ({
      name: title, venue, city, latitude: '53.474', longitude: '-2.241', festival, source,
      concert_date: `2027-04-${day}T19:00:00Z`, metadata: JSON.stringify(lineup),
    });
    const ids = { Northlane: 1, Vana: 2, Opeth: 9 };
    const stored = { ...show(first), id: 1, bands: [{ band: ids[first.band], band_rel: { name: first.band } }] };
    return checkDuplicateConcert({
      concert: show(second), bandIds: [ids[second.band]], bandNames: [second.band], tx: txTho1361([stored]),
    }).then((r) => r.isDuplicate);
  };
  const northlaneAt = (over) => ({ band: 'Northlane', title: 'Northlane @ Fållan', ...over });
  const opethAt = (over) => ({ band: 'Opeth', title: 'Opeth @ Fållan', ...over });

  it('knows the room when the title and the venue write it differently', async () => {
    for (const [room, venue] of [
      ['O2 Ritz', 'O2 Ritz Manchester'], ['O2 Ritz Manchester', 'O2 Ritz'], ['Debaser', 'Debaser Strand'],
      ['Fallan', 'Fållan Stora Scenen'], ['Festsaal', 'Festsaal Kreuzberg'],
      ['Festival Hall', 'Festival Hall'], ['Royal Festival Hall', 'Royal Festival Hall London'], ['Meeting Point', 'Meeting Point'],
      ['Festivalhalle Durlach', 'Festivalhalle Durlach'], ['The Meeting House', 'The Meeting House'], ['Open Stage', 'Open Stage'], ['Studio On Air', 'Studio On Air'], ['Festival Dome', 'Festival Dome'],
      ['Open Air Theatre', 'Open Air Theatre'], ['Festival Concert Hall', 'Festival Concert Hall'], ['Festival Pier', 'Festival Pier'],
      ['Festival Arts Centre', 'Festival Arts Centre'], ['Palais des Festivals', 'Palais des Festivals'], ['Arena Festivalna', 'Arena Festivalna'],
      ['Дом', 'Дом культуры'], ['O2 Ritz\n', 'O2 Ritz'],
    ]) {
      for (const at of ['@', 'at', 'AT']) {
        expect(await pairTho1361(
          northlaneAt({ title: `Northlane ${at} ${room}`, venue }),
          opethAt({ title: `Opeth ${at} ${room}`, venue, day: 26 }),
        )).toBe(false);
      }
    }
  });

  it('merges two sources a day apart when an act is on both, however few are linked', async () => {
    const lineup = ['Opeth', 'Northlane'];
    expect(await pairTho1361(northlaneAt(), opethAt({ day: 23, source: 'songkick', lineup }))).toBe(true);
    expect(await pairTho1361(northlaneAt(), northlaneAt({ title: 'Northlane @ Fallan', venue: 'Fallan', day: 23, source: 'songkick' }))).toBe(true);
    // One source's two days, or two days between them, are two shows.
    expect(await pairTho1361(northlaneAt(), opethAt({ day: 23, lineup }))).toBe(false);
    expect(await pairTho1361(northlaneAt(), opethAt({ day: 24, source: 'songkick', lineup }))).toBe(false);
  });

  it('does not take a festival for a room because it is named for its town or its grounds', async () => {
    for (const [event, venues] of [
      ['Manchester', ['Orange Stage', 'Arena']], ['Wacken', ['Wacken Open Air', 'Wacken Open Air']],
      ['Hellfest', ['Hellfest Grounds', 'Hellfest Grounds']], ['Graspop', ['Graspop Metal Meeting', 'Graspop Metal Meeting']],
      ['Resurrection Fest', ['Resurrection Fest', 'Resurrection Fest']], ['Wacken Open Air', ['Festivalgelände', 'Festivalgelände']],
      ['Manchester Metal Weekend', ['Main Stage', 'Main Stage']],
      ['Center Stage Weekender', ['Main Stage', 'Main Stage']], ['Copenhell', ['Copenhell Festivalplads', 'Copenhell Festivalplads']],
      ['Sweden Rock', ['Sweden Rock Festival', 'Sweden Rock Festival']], ['Summer Breeze', ['Summer Breeze Open Air', 'Summer Breeze Open Air']],
      ['Resurrection Fest', ['Resurrection', 'Resurrection']], ['Summer Breeze', ['Summer Breeze Openair', 'Summer Breeze Openair']],
      ['Openair Gampel', ['Openair Gampel', 'Openair Gampel']],
      ['Graspop Metal Meeting 2027', ['Graspop Metal Meeting 2027', 'Graspop Metal Meeting 2027']], ['Graspop', ['Graspop Metal Meeting 2027', 'Graspop Metal Meeting 2027']],
      ['Graspop', ['Graspop Metal Meeting, Dessel', 'Graspop Metal Meeting, Dessel']], ['Sweden Rock', ['Sweden Rock Festival Manchester', 'Sweden Rock Festival Manchester']],
      ['Festival de Nîmes', ['Festival de Nîmes', 'Festival de Nîmes']],
    ]) {
      expect(await pairTho1361(
        northlaneAt({ title: `Northlane @ ${event}`, venue: venues[0] }), opethAt({ title: `Opeth @ ${event}`, venue: venues[1], day: 23 }),
      ), event).toBe(true);
    }
  });

  it('knows a festival by its name before the town, and by a longer word', async () => {
    for (const [event, venue, city] of [
      ['Open Air St. Gallen', 'Open Air St. Gallen', 'St. Gallen'], ['Sweden Rock Festival Norje', 'Sweden Rock', 'Norje'],
      ['Malmöfestivalen', 'Malmöfestivalen', 'Malmö'], ['Stockholm Jazzfestival', 'Stockholm Jazzfestival', 'Stockholm'],
      ['Gurtenfestival', 'Gurtenfestival', 'Bern'], ['Piknikfestivalet', 'Piknikfestivalet', 'Oslo'],
    ]) {
      expect(await pairTho1361(
        northlaneAt({ title: `Northlane @ ${event}`, venue, city }), opethAt({ title: `Opeth @ ${event}`, venue, city, day: 23 }),
      ), event).toBe(true);
    }
  });

  it('flags the days of a festival whose venue says it is one, as before', async () => {
    for (const [event, venue, city] of [
      ['Wacken', 'Wacken Open Air', 'Wacken'], ['Graspop', 'Graspop Metal Meeting Dessel', 'Dessel'],
    ]) {
      const day = (id, band, date) => ({
        ...storedVana({ id, name: `${band} @ ${event}`, venue, city, concert_date: new Date(date) }),
        bands: [{ band: id, band_rel: { name: band } }],
      });
      const concert = { ...day(undefined, 'Opeth', '2027-04-23T19:00:00Z'), concert_date: '2027-04-23T19:00:00Z' };
      await checkDuplicateConcert({
        concert, bandIds: [9], bandNames: ['Opeth'], tx: txTho1361([day(1, 'Northlane', '2027-04-22T19:00:00Z')]),
      });
      expect(concert.festival, event).toBe(true);
    }
  });

  it('knows a long or misspelled room, on either kind of title', async () => {
    const studion = 'Kulturhuset Stadsteatern Studion';
    const nextDay = { venue: studion, day: 23, source: 'songkick' };
    expect(await pairTho1361(
      northlaneAt({ band: 'Vana', title: `Vana at ${studion}`, venue: studion }), opethAt({ title: `Opeth at ${studion}`, ...nextDay }),
    )).toBe(false);
    expect(await pairTho1361(
      northlaneAt({ title: 'Northlane @ Slaktkyrkan', venue: 'Slaktkykran' }), opethAt({ title: 'Opeth @ Slaktkyrkan', venue: 'Slaktkykran', day: 26 }),
    )).toBe(false);
  });

  it('merges on a title that is a band known by a name with brackets', async () => {
    for (const name of ['Polaris (AUS)', 'Polaris']) {
      const { isDuplicate } = await checkDuplicateConcert({
        concert: incomingNorthlane({ metadata: null, name: 'Album Launch' }), bandIds: [7], bandNames: ['Polaris (AUS)'],
        tx: txTho1361([storedVana({ name, metadata: null })]),
      });
      expect(isDuplicate).toBe(true);
    }
  });

  it("keeps two bands apart in rooms whose names are nearly the same", async () => {
    expect(await pairTho1361(
      northlaneAt({ title: 'Northlane', venue: 'O2 Academy 1' }), opethAt({ title: 'Opeth', venue: 'O2 Academy 2' }),
    )).toBe(false);
  });

  it("takes an unflagged page into the festival that is already stored", async () => {
    for (const day of [23, 25]) {
      expect(await pairTho1361(
        northlaneAt({ title: 'Northlane @ Graspop', venue: 'Graspop', festival: true }),
        opethAt({ title: 'Opeth @ Graspop', venue: 'Graspop', day }),
      )).toBe(true);
    }
  });

  it("still joins a festival's pages that nothing has flagged", async () => {
    const leeds = (band, over) => ({ band, title: `${band} @ Live at Leeds`, ...over });
    expect(await pairTho1361(leeds('Northlane', { venue: 'Stylus' }), leeds('Opeth', { venue: 'Key Club' }))).toBe(true);
    expect(await pairTho1361(leeds('Northlane', { venue: 'Stylus' }), leeds('Opeth', { venue: 'Key Club', day: 23 }))).toBe(true);
    const fest = (band, over) => ({ band, title: `${band} @ Resurrection Fest`, ...over });
    expect(await pairTho1361(fest('Northlane', { venue: 'Resurrection Fest' }), fest('Opeth', { venue: 'Main Stage' }))).toBe(true);
    // Titled for the venue on one page only, on two days, whichever is first.
    const grounds = { venue: 'Resurrection Fest' };
    expect(await pairTho1361(fest('Northlane', grounds), fest('Opeth', { venue: 'Main Stage', day: 23 }))).toBe(true);
    expect(await pairTho1361(fest('Northlane', { venue: 'Main Stage' }), fest('Opeth', { ...grounds, day: 23 }))).toBe(true);
    // One room on one day, spelled two ways.
    expect(await pairTho1361(northlaneAt(), opethAt({ title: 'Opeth @ Fallan', venue: 'Fallan' }))).toBe(true);
  });

  it("merges two sources' dates a day apart when one names an act of the other's three", async () => {
    const threeActs = storedVana({
      name: 'Northlane @ The Fonda Theatre', venue: 'The Fonda Theatre',
      bands: ['Northlane', 'Vana', 'Cenobia'].map((name, i) => ({ band: i + 1, band_rel: { name } })),
    });
    const dayseeker = (over) => checkDuplicateConcert({
      concert: incomingNorthlane({
        name: 'Dayseeker and Northlane', venue: 'The Fonda Theatre', source: 'songkick',
        metadata: '["Dayseeker","Northlane"]', concert_date: '2027-04-23T03:00:00Z', ...over,
      }),
      bandIds: [9], bandNames: ['Dayseeker'], tx: txTho1361([threeActs]),
    });

    expect((await dayseeker()).isDuplicate).toBe(true);
    expect((await dayseeker({ concert_date: '2027-04-24T03:00:00Z' })).isDuplicate).toBe(false);
    expect((await dayseeker({ source: 'bandsintown' })).isDuplicate).toBe(false);
  });

  it("does not take another day's show in the room for one of three acts' show there", async () => {
    const opeth = (over) => ({
      concert: incomingNorthlane({ name: 'Opeth', venue: 'O2 Ritz', source: 'songkick', metadata: '["Opeth"]', concert_date: '2027-04-26T18:00:00Z', ...over }),
      bandIds: [9], bandNames: ['Opeth'],
    });
    const threeActs = {
      name: 'Northlane', venue: 'O2 Ritz',
      bands: [1, 2, 3].map((band) => ({ band, band_rel: { name: `Band ${band}` } })),
    };
    const into = (show, row) => checkDuplicateConcert({ ...show, tx: txTho1361([storedVana(row)]) });

    expect((await into(opeth(), threeActs)).isDuplicate).toBe(false);
    expect((await into(opeth({ concert_date: '2027-04-23T18:00:00Z' }), threeActs)).isDuplicate).toBe(false);
    // As before: a festival's days, and one day. No venue, so only the city rule can match.
    const noRoom = { ...threeActs, venue: null };
    expect((await into(opeth({ venue: null }), { ...noRoom, festival: true })).isDuplicate).toBe(true);
    expect((await into(opeth({ venue: null, festival: true }), noRoom)).isDuplicate).toBe(true);
    expect((await into(opeth({ venue: null, concert_date: '2027-04-22T18:00:00Z' }), noRoom)).isDuplicate).toBe(true);
    expect((await into(opeth({ venue: null }), noRoom)).isDuplicate).toBe(false);
  });

  it('keeps two shows that share only a promoter', async () => {
    const promoted = '["Winiary Bookings"]';
    const { isDuplicate } = await check(
      incomingNorthlane({ metadata: promoted }), storedVana({ metadata: promoted }));
    expect(isDuplicate).toBe(false);
  });

  it('keeps the next night, and the same night in another city', async () => {
    expect((await check(incomingNorthlane({ concert_date: '2027-04-23T18:00:00Z' }), storedVana())).isDuplicate).toBe(false);
    expect((await check(
      incomingNorthlane({ city: 'Glasgow', latitude: '55.866', longitude: '-4.268' }), storedVana(),
    )).isDuplicate).toBe(false);
  });

  it('leaves festivals on either side to their own rules', async () => {
    expect((await check(incomingNorthlane(), storedVana({ festival: true, name: 'Some Fest' }))).isDuplicate).toBe(false);
    expect((await check(incomingNorthlane({ festival: true, name: 'Some Fest' }), storedVana())).isDuplicate).toBe(false);
  });
});
