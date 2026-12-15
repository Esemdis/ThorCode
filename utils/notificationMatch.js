/**
 * Who wants to hear about a concert.
 *
 * Lifted out of concertNotifyDigest.js when the Discord path started matching
 * subscriptions too. Both callers have to agree on what "matches" means — the
 * daily email digest and the instant Discord post are the same promise made to
 * the user twice, and two copies of this rule would drift the first time one
 * side gained a subscription kind.
 */

// Case-insensitive containment, the only honest comparison against `name` and
// `venue`: both are scraped strings nobody normalises, and the same festival
// arrives as "Copenhell", "COPENHELL 2027" or "Copenhell 2027 - Day 1"
// depending on the source. A substring hit is a hint, which is why the UI says
// so rather than promising the watch cannot miss.
function containsInsensitive(haystack, needle) {
  if (typeof haystack !== "string" || typeof needle !== "string") return false;
  return haystack.toLowerCase().includes(needle.toLowerCase());
}

// Which subscription kinds match a given concert:
// - tour set              -> an event whose name or venue contains it,
//                            optionally narrowed to a venue whose name contains
//                            venue_query
// - band + city both set  -> that band, playing that exact city
// - band only             -> that band, any city
// - city only             -> a band the subscriber follows, playing that city
//
// `bandIds` are the acts that are news on this concert, not its whole bill:
// every act on a show just found, only the added ones on a show already known.
// So a band watch fires when that band joins a festival, not again each time
// someone else does, while a tour watch fires on every act that joins.
//
// `followedBandIds` is the subscriber's own wishlist, as a Set of band ids, and
// only the city-only kind consults it. Naming a band in the watch is already
// the request, so a band or band+city watch fires whether or not the band is
// also on the wishlist.
//
// The city-only kind used to mean "any band at all", which read the same as
// "my bands" only while one account existed. Band rows are global and the
// scraper syncs every one of them (GET /data/concerts/bands is unfiltered), so
// a second user signing up turned every city watch into a feed of other
// people's artists.
function subscriptionMatches(sub, concert, bandIds, followedBandIds) {
  // Deliberately before the band and city branches, and deliberately not
  // combined with them: a tour watch is about the event, not the bill. A
  // festival is announced with a date and a venue and no lineup at all, so
  // anything requiring a known band would fire months late or never. The POST
  // route keeps the kinds apart, so a row with both is malformed rather than a
  // combination this has to define.
  //
  // The venue counts as well as the name. Bandsintown files a festival's acts
  // under the festival as the venue, and the row's name is whichever source's
  // won, which can be an act's own name.
  if (sub.tour_query != null) {
    if (!containsInsensitive(concert.name, sub.tour_query) && !containsInsensitive(concert.venue, sub.tour_query)) {
      return false;
    }
    if (sub.venue_query != null) return containsInsensitive(concert.venue, sub.venue_query);
    return true;
  }
  if (sub.band_id != null && sub.city_id != null) {
    return bandIds.includes(sub.band_id) && concert.city_id === sub.city_id;
  }
  if (sub.band_id != null) return bandIds.includes(sub.band_id);
  if (sub.city_id != null) {
    if (concert.city_id !== sub.city_id) return false;
    // No follow set means no match, rather than the old wildcard: a caller that
    // forgets to pass one should go quiet, not silently reopen the leak.
    if (!followedBandIds) return false;
    // Any one band on the bill is enough — support slots and festivals put
    // several on a single concert row.
    return bandIds.some((id) => followedBandIds.has(id));
  }
  // Nothing set at all. The columns allow it even though the POST route rejects it,
  // and a row written by hand or by a future backfill must not become a
  // wildcard that forwards the whole database to whoever owns it.
  return false;
}

/**
 * Groups concerts by the user whose subscriptions matched them.
 *
 * @param {Array} concerts - rows selecting at least id, name, venue, city_id
 *   and bands.band_rel.id, where `bands` holds only the acts that are news (see
 *   subscriptionMatches)
 * @param {Array} subscriptions - NotificationSubscription rows, each including
 *   user_rel with id and email
 * @param {Map<string, Set<number>>} followedByUser - user id -> the band ids on
 *   that user's wishlist. Scopes city-only watches; see subscriptionMatches.
 * @returns {Map<string, {email: string|null, concerts: Array}>}
 */
function matchesByUser(concerts, subscriptions, followedByUser = new Map()) {
  // Keyed by concert id rather than pushed onto an array: watching a band and
  // watching the city it plays both match the same show, and the user should
  // be told about it once.
  const buckets = new Map();

  for (const concert of concerts) {
    const bandIds = (concert.bands ?? []).map((b) => b.band_rel.id);
    for (const sub of subscriptions) {
      const uid = sub.user_rel?.id ?? sub.user_id;
      if (!subscriptionMatches(sub, concert, bandIds, followedByUser.get(uid))) continue;

      if (!buckets.has(uid)) {
        buckets.set(uid, { email: sub.user_rel?.email ?? null, items: new Map() });
      }
      const bucket = buckets.get(uid);
      if (!bucket.items.has(concert.id)) bucket.items.set(concert.id, concert);
    }
  }

  return new Map(
    [...buckets].map(([uid, { email, items }]) => [uid, { email, concerts: [...items.values()] }]),
  );
}

/**
 * Builds the follow map matchesByUser and subscriptionMatches expect.
 *
 * Wishlist is one-per-user (`user_id @unique`), so this is a straight fold, but
 * both notification paths need the identical shape and neither should have to
 * remember that `bands` holds WishlistBandReference rows rather than bands.
 *
 * @param {Array} wishlists - rows selecting user_id and bands.band_id
 * @returns {Map<string, Set<number>>}
 */
function followedBandsByUser(wishlists) {
  const byUser = new Map();
  for (const wishlist of wishlists) {
    const ids = (wishlist.bands ?? []).map((b) => b.band_id ?? b.band_rel?.id).filter((id) => id != null);
    const existing = byUser.get(wishlist.user_id);
    if (existing) ids.forEach((id) => existing.add(id));
    else byUser.set(wishlist.user_id, new Set(ids));
  }
  return byUser;
}

// Strongest first, as prisma/schema.prisma's BandTier lists them.
const FOLLOWED_TIER_ORDER = ["LOVE", "LIKE", "FOLLOW"];

/**
 * Each user's wishlist tier per band id, read from the same rows as
 * followedBandsByUser. Kept apart from it because the matcher only needs to
 * know whether a band is followed; the email also needs how much (THO-1070).
 * A band on two of one user's wishlists keeps its stronger tier.
 *
 * @returns {Map<string, Map<number, string>>}
 */
function followedTiersByUser(wishlists) {
  const byUser = new Map();
  for (const wishlist of wishlists) {
    if (!byUser.has(wishlist.user_id)) byUser.set(wishlist.user_id, new Map());
    const tiers = byUser.get(wishlist.user_id);
    for (const b of wishlist.bands ?? []) {
      const id = b.band_id ?? b.band_rel?.id;
      if (id == null || !b.tier) continue;
      const held = tiers.get(id);
      if (!held || FOLLOWED_TIER_ORDER.indexOf(b.tier) < FOLLOWED_TIER_ORDER.indexOf(held)) tiers.set(id, b.tier);
    }
  }
  return byUser;
}

module.exports = { subscriptionMatches, matchesByUser, followedBandsByUser, followedTiersByUser };
