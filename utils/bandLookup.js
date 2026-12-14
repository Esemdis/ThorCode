const { canonicalBandName } = require('./lineupNames');

/**
 * Reads every band once and answers which stored band a name is, by canonical
 * name. The one place the rule lives, for /bulk, enrich-lineup, the lineup add
 * and findBandByCanonicalName.
 *
 * Matched on the canonical form rather than a similarity score. The score this
 * replaced put "Alestorm" on "Halestorm" at 0.93 and "Nothing" on "Nothing
 * More" at 0.75: close enough to link, different enough to put a show on the
 * map that the band is not playing.
 *
 * @param {object} db - prisma, or a transaction
 * @param {object} [select] - extra fields to read; id and name always are
 * @returns {Promise<{ bands: object[], match: (name: string) => (object|null) }>}
 */
async function loadBandMatcher(db, select = {}) {
  const bands = await db.band.findMany({ select: { id: true, name: true, ...select }, orderBy: { id: 'asc' } });
  const byCanonical = new Map();
  for (const band of bands) {
    const key = canonicalBandName(band.name);
    // Rows are read oldest first, so the first one seen for a key is the lowest
    // id and stays: where production holds two rows for one name, the same one
    // always answers. An empty key (a name of only symbols) never matches, or
    // two such bands would be taken for each other.
    if (key && !byCanonical.has(key)) byCanonical.set(key, band);
  }
  const match = (name) => {
    const key = canonicalBandName(name);
    return (key && byCanonical.get(key)) || null;
  };
  return { bands, match };
}

/**
 * The stored band whose name is the same as `name` once case, punctuation,
 * accents and a country suffix are ignored — the comparison /bulk and
 * enrich-lineup already use. Band.name is unique only byte for byte, so
 * "Gojira" and "GOJIRA" are two rows to the database and one band to everyone
 * else; an add that only asked for the exact name made the second.
 *
 * Reads every band, as those two do: a canonical key cannot be put in a WHERE.
 * Lowest id wins when production already holds duplicates, so the same name
 * always answers with the same row.
 *
 * @param {object} db - prisma, or a transaction
 * @param {string} name
 * @param {object} [select] - extra fields to return; id and name always are
 */
async function findBandByCanonicalName(db, name, select = {}) {
  const key = canonicalBandName(name);
  // A name with no letters or digits has no key to compare; exact match only.
  if (!key) return db.band.findFirst({ where: { name }, select: { id: true, name: true, ...select } });
  const matcher = await loadBandMatcher(db, select);
  return matcher.match(name);
}

module.exports = { findBandByCanonicalName, loadBandMatcher };
