/**
 * Discord embeds for a set of new concerts, and for a week's recap of them.
 *
 * Extracted from routes/data/wishlists/notify.js when a second caller appeared:
 * the wishlist digest titles its embed after a band, while the subscription
 * post covers whatever the user happens to watch and has no single band to name
 * — hence the title being passed in rather than derived from one.
 *
 * The limits below are Discord's, and exceeding any of them fails the whole
 * POST rather than truncating it, so the splitting here is what keeps a busy
 * announcement from silently not arriving.
 */

const { countryFlag } = require("./countries");

// 6000 is the real cap across an embed; 5800 leaves room for the title and
// footer that are added after the fields are measured.
const EMBED_CHAR_LIMIT = 5800;
const FIELD_VALUE_LIMIT = 1024;
const FIELD_NAME_LIMIT = 256;
const MAX_FIELDS = 25;
const TITLE_LIMIT = 256;
// A scraped link can be any length. Past this the show is announced without
// it: a field over 1,024 makes Discord refuse the whole message with a 400,
// which the notify route treats as permanent, so one long link used to drop
// every show after it for good. 500 leaves the rest of the field its room.
const LINK_URL_MAX = 500;
const VENUE_TEXT_MAX = 200;
const NOTE_MAX = 250;

// The first n UTF-16 units, minus a high surrogate left alone at the end. A cut
// through an emoji leaves half of it, which JSON.stringify sends as a bare
// \ud83d escape and Discord refuses with a 400: the permanent-drop failure
// THO-978 exists to remove.
const sliceWhole = (text, n) => {
  const part = text.slice(0, n);
  const last = part.charCodeAt(part.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? part.slice(0, -1) : part;
};

// The first max-1 characters and an ellipsis, so the result is max at most.
const cut = (text, max) => (text.length > max ? `${sliceWhole(text, max - 1)}…` : text);

// Cutting escaped text can leave half an escape: a lone backslash at the end
// would escape the "]" that follows it.
const withoutDanglingEscape = (text) => {
  const trailing = text.match(/\\+$/)?.[0].length ?? 0;
  return trailing % 2 === 1 ? text.slice(0, -1) : text;
};

function buildDiscordEmbeds({ title: fullTitle, concerts }) {
  const title = cut(String(fullTitle), TITLE_LIMIT);
  const fields = [];

  for (const concert of concerts ?? []) {
    const date = concert.concert_date
      ? new Date(concert.concert_date).toLocaleDateString("en-GB", { timeZone: "UTC", day: "2-digit", month: "short", year: "numeric" })
      : "TBA";
    const location = [concert.city, concert.country].filter(Boolean).map(escapeMarkdown).join(", ");
    const venue = withoutDanglingEscape(cut(escapeMarkdown(concert.venue || "Unknown venue"), VENUE_TEXT_MAX));
    const rawLabel = `${date} — ${location}`;
    const label = rawLabel.length > FIELD_NAME_LIMIT ? sliceWhole(rawLabel, FIELD_NAME_LIMIT - 1) + "…" : rawLabel;
    const venueStr = concert.url && concert.url.length <= LINK_URL_MAX ? `[${venue}](${concert.url})` : venue;
    // An act joining a show already announced: which acts are the news, ahead
    // of a festival's lineup that can run to the field's limit.
    const added = Array.isArray(concert.new_acts) && concert.new_acts.length
      ? `\n**New on the bill:** ${concert.new_acts.map(escapeMarkdown).join(", ")}`
      : "";
    // What is being said about the show, for a post about more than one
    // thing: "Sold out", "On sale today".
    const note = typeof concert.note === "string" && concert.note ? `\n**${escapeMarkdown(cut(concert.note, NOTE_MAX))}**` : "";
    // A line of its own for the listing, where the caller asked for one: the
    // venue above links to the same page, but an alert about tickets should
    // not make someone work out that the venue's name is the way to them.
    const tickets = concert.tickets?.url && concert.tickets.url.length <= LINK_URL_MAX ? `\n🎟 [${escapeMarkdown(concert.tickets.label)}](${concert.tickets.url})` : "";
    const head = venueStr + note + tickets + (added.length > 300 ? `${sliceWhole(added, 299)}…` : added);

    let lineup = [];
    try { lineup = JSON.parse(concert.metadata || "[]"); } catch {}
    // metadata is free-form text. Anything but a list of names threw on
    // .join, outside the post's own try, and took the whole notify run down.
    if (!Array.isArray(lineup)) lineup = [];
    lineup = lineup.filter((n) => typeof n === "string").map(escapeMarkdown);
    const fullLineup = lineup.length ? `\n${lineup.join(", ")}` : "";
    // Zero when the head alone fills the field: no lineup, rather than the
    // negative length that made slice() keep nearly all of it.
    const maxLineup = Math.max(0, FIELD_VALUE_LIMIT - head.length - 1);
    const lineupStr = fullLineup.length > maxLineup ? (maxLineup > 0 ? withoutDanglingEscape(sliceWhole(fullLineup, maxLineup - 1)) + "…" : "") : fullLineup;

    // Backstop: with both links at their cap the head alone can pass the
    // limit. Cut anywhere, even inside a link, rather than lose the message.
    fields.push({ name: label, value: cut(head + lineupStr, FIELD_VALUE_LIMIT), inline: false });
  }

  const footer = `${fields.length} new concert${fields.length !== 1 ? "s" : ""}`;
  const baseChars = title.length + footer.length;

  const embeds = [];
  let current = [];
  let currentChars = baseChars;

  for (const field of fields) {
    const fieldChars = field.name.length + field.value.length;
    if (current.length > 0 && (currentChars + fieldChars > EMBED_CHAR_LIMIT || current.length >= MAX_FIELDS)) {
      embeds.push({ title, color: 0x5865f2, fields: current, footer: { text: footer } });
      current = [];
      currentChars = baseChars;
    }
    current.push(field);
    currentChars += fieldChars;
  }

  if (current.length > 0 || embeds.length === 0) {
    embeds.push({ title, color: 0x5865f2, fields: current, footer: { text: footer } });
  }

  return embeds;
}

// Room left for the "+N more cities" field that closes a long recap.
const OVERFLOW_RESERVE = 80;
// Long enough for a busy week's bands, short enough to leave the cities
// most of the embed.
const BAND_LIST_LIMIT = 1800;
const CITY_LIST_LIMIT = 300;

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// Discord reads band names as markdown: one with an asterisk or an underscore
// in it would set the rest of the list in italics.
const escapeMarkdown = (text) => String(text).replace(/([\\*_~`|>[\]()])/g, "\\$1");

/**
 * As many items as fit in `max` characters, with what did not fit counted at
 * the end: "Ghost, Opeth and 12 more".
 *
 * @param {string[]} items
 * @param {number} max
 * @param {{sep?: string, more?: (n: number) => string}} [options]
 */
function listWithin(items, max, { sep = ", ", more = (n) => ` and ${n} more` } = {}) {
  let out = "";
  for (const [i, item] of items.entries()) {
    const next = out ? `${out}${sep}${item}` : item;
    const left = items.length - i - 1;
    if (next.length + (left > 0 ? more(left).length : 0) > max) {
      // The check one item back made room for exactly this tail.
      return out ? `${out}${more(items.length - i)}` : `${item.slice(0, max - 1)}…`;
    }
    out = next;
  }
  return out;
}

// Spelled out rather than asked of Intl, whose en-GB says "Sep" or "Sept"
// depending on the ICU the server's Node was built with.
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// "28 Sep – 4 Oct 2026", "5–11 Oct 2026", or across a new year in full. The
// days are plain "YYYY-MM-DD" dates, read as written.
function dayRange(first, last) {
  const [a, b] = [first, last].map((day) => day.split("-").map(Number));
  const dayMonth = ([, m, d]) => `${d} ${MONTHS[m - 1]}`;
  const full = (date) => `${dayMonth(date)} ${date[0]}`;
  if (a[0] !== b[0]) return `${full(a)} – ${full(b)}`;
  if (a[1] !== b[1]) return `${dayMonth(a)} – ${full(b)}`;
  return `${a[2]}–${full(b)}`;
}

// One show's day, read in UTC as concert_date is filed.
function dayLabel(date) {
  if (!date) return "Date TBA";
  const d = new Date(date);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

// "**12 Mar 2027** — Ghost, Opeth": when, and which of your bands.
const showLine = (concert) =>
  `**${dayLabel(concert.concert_date)}** — ${concert.bands.map((b) => escapeMarkdown(b.name)).join(", ")}`;

// The flag says the country, so the city's name can stand alone after it.
function cityLabel({ city, country }) {
  return `${countryFlag(country)} ${escapeMarkdown(city || "Unknown city")}`.trim();
}

/**
 * A field per city, biggest first, until the embed is full; the rest are summed
 * in one last field. Returns the characters used.
 */
function cityFields(cities, fields, used, prefix = "") {
  for (const [i, city] of cities.entries()) {
    const name = `${prefix}${cityLabel(city)} · ${city.count}`;
    const value = listWithin(city.concerts.map(showLine), CITY_LIST_LIMIT, {
      sep: "\n", more: (n) => `\n+${plural(n, "more show", "more shows")}`,
    }) || "—";
    const last = i === cities.length - 1;
    const full = fields.length === MAX_FIELDS - 1 && !last;
    if (full || used + name.length + value.length + (last ? 0 : OVERFLOW_RESERVE) > EMBED_CHAR_LIMIT) {
      const rest = cities.slice(i);
      const field = {
        name: `+${plural(rest.length, "more city", "more cities")}`,
        value: plural(rest.reduce((sum, c) => sum + c.count, 0), "concert", "concerts"),
        inline: false,
      };
      fields.push(field);
      return used + field.name.length + field.value.length;
    }
    fields.push({ name, value, inline: false });
    used += name.length + value.length;
  }
  return used;
}

/**
 * One embed for a week's recap (see utils/weeklyRecap.js): the total, every
 * band with its count, and a field per city with its shows, one to a line.
 *
 * Cities are added biggest first until the embed is full, and the rest are
 * summed in one last field, so a busy week is cut short rather than refused.
 */
function buildRecapEmbed(recap) {
  const title = `Week ${recap.week}: ${recap.total > 0 ? plural(recap.total, "new concert", "new concerts") : "similar bands near you"}`;
  const counted = (b) => `**${escapeMarkdown(b.name)}**${b.count > 1 ? ` (${b.count})` : ""}`;

  const where = plural(recap.cities.length, "city", "cities")
    + (recap.country_count > 0 ? ` in ${plural(recap.country_count, "country", "countries")}` : "");
  const days = dayRange(recap.first_day, recap.last_day);
  const heading = recap.total > 0 ? `${days} · ${where}` : days;
  const bands = listWithin(recap.bands.map(counted), BAND_LIST_LIMIT);
  const description = bands ? `${heading}\n\n${bands}` : heading;

  const fields = [];
  const used = cityFields(recap.cities, fields, title.length + description.length);
  // After the cities, which come first: it gets what room they leave, or none.
  const similar = recap.similar;
  if (similar && fields.length < MAX_FIELDS - 1 && used + 200 < EMBED_CHAR_LIMIT) {
    const head = {
      name: `Similar bands near you · ${plural(similar.total, "concert", "concerts")}`,
      value: "In the cities you watch, by artists like the ones on your wishlist.",
      inline: false,
    };
    fields.push(head);
    cityFields(similar.cities, fields, used + head.name.length + head.value.length, "↳ ");
  }

  return { title, description, color: 0x5865f2, fields };
}

module.exports = { buildDiscordEmbeds, buildRecapEmbed };
