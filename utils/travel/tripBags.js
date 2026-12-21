// A bag's photo is a base64 data URL of up to 300,000 characters. Selecting it
// through each item's `bag_rel` sent it once for every item packed in the bag,
// so a bag holding 40 items sent it 40 times (THO-1086). The reads below send
// `bag_rel` without it and the photo once per bag, in a `bags` map beside the
// items.

// The three fields of a bag that are small enough to repeat on every item.
const TRIP_ITEM_BAG_SELECT = { select: { id: true, name: true, brand: true } };

/**
 * The bags the given trip items sit in, each once, with its photo.
 *
 * Keyed by the bag's gear id, which is the item's `bag_id`. Scoped to the
 * caller's gear, so a bag id that points at somebody else's row gets no photo.
 *
 * @param {object} prisma - The Prisma client.
 * @param {string} userId
 * @param {Array<{ bag_id?: number|null }>} items
 * @returns {Promise<Record<number, { id: number, name: string, brand: string|null, photo: string|null }>>}
 */
async function bagsOfTripItems(prisma, userId, items) {
  const ids = [...new Set(items.map((item) => item.bag_id).filter(Number.isInteger))];
  if (ids.length === 0) return {};
  const rows = await prisma.gearItem.findMany({
    where: { id: { in: ids }, user_id: userId },
    select: { id: true, name: true, brand: true, photo: true },
  });
  return Object.fromEntries(rows.map((row) => [row.id, row]));
}

module.exports = { TRIP_ITEM_BAG_SELECT, bagsOfTripItems };
