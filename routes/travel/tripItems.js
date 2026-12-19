const express = require("express");
const router = express.Router({ mergeParams: true });
const { param, validationResult } = require("express-validator");

const auth = require("../../auth/verifyJWT");
const roleCheck = require("../../middlewares/roleCheck");
const ownsTrip = require("../../middlewares/ownsTrip");
const prisma = require("../../prisma/client");
const { fail } = require("../../utils/apiResponse");
const { parseReorder, MAX_ENTRIES } = require("../../utils/travel/reorder");
const { normaliseTripItemInput, isId, VALID_STATUSES } = require("../../utils/travel/tripItemInput");

// travel-bag replaces or appends the row it gets back from POST and PATCH, and
// groups it by bag_rel; without it the item sat under no bag until a reload
// (THO-1126). One row per call, so its photo goes out once and the photo stays
// here, on purpose: GET /travel/trips/:id and loadout apply send three fields
// per item and the bag photo once, in `bags` (THO-1086), which is not worth
// doing for a single row.
const TRIP_ITEM_BAG_SELECT = { select: { id: true, name: true, brand: true, photo: true } };

router.use(auth);
router.use(roleCheck(["USER", "ADMIN"]));
router.use(ownsTrip);

// GET /travel/trips/:tripId/items
router.get("/", async (req, res) => {
  try {
    const items = await prisma.tripItem.findMany({
      where: { trip_id: req.tripId },
      include: { gear_item_rel: true },
      orderBy: [{ sort_order: "asc" }, { created_at: "asc" }],
    });
    res.json({ data: items });
  } catch (err) {
    fail(res, err, { context: `GET items (trip ${req.tripId})` });
  }
});

// POST /travel/trips/:tripId/items
router.post("/", async (req, res) => {
  const { data, error } = normaliseTripItemInput(req.body);
  if (error) return res.status(400).json({ error });
  const { worn, per_day } = data;

  try {
    // Linking to gear reads the gear row anyway — for its worn flag — so the
    // ownership filter rides along on a query that has to happen regardless.
    let resolvedWorn = worn !== undefined ? worn : false;
    let resolvedPerDay = per_day ?? null;
    if (data.gear_item_id) {
      const gear = await prisma.gearItem.findFirst({
        where: { id: data.gear_item_id, user_id: req.user.id },
        select: { worn: true, per_day: true },
      });
      if (!gear) return res.status(404).json({ error: "Gear item not found" });
      if (worn === undefined) resolvedWorn = gear.worn;
      // A medicine's dose comes with it, as a loadout apply carries it.
      if (per_day === undefined) resolvedPerDay = gear.per_day ?? null;
    }
    if (data.bag_id != null) {
      const bag = await prisma.gearItem.findFirst({
        where: { id: data.bag_id, user_id: req.user.id },
        select: { id: true },
      });
      if (!bag) return res.status(404).json({ error: "Bag not found" });
    }

    const item = await prisma.tripItem.create({
      data: { trip_id: req.tripId, ...data, worn: resolvedWorn, per_day: resolvedPerDay },
      include: { gear_item_rel: true, bag_rel: TRIP_ITEM_BAG_SELECT },
    });
    res.status(201).json({ data: item });
  } catch (err) {
    fail(res, err, { context: `POST item (trip ${req.tripId})` });
  }
});

// PATCH /travel/trips/:tripId/items/reorder — bulk sort_order update.
// Declared before /:itemId so "reorder" isn't read as an item id.
router.patch("/reorder", async (req, res) => {
  const { entries, error } = parseReorder(req.body?.items, "items");
  if (error) return res.status(400).json({ error });

  try {
    await prisma.$transaction(
      entries.map(({ id, sort_order }) =>
        prisma.tripItem.updateMany({
          where: { id, trip_id: req.tripId },
          data: { sort_order },
        })
      )
    );
    res.json({ message: "Reordered" });
  } catch (err) {
    fail(res, err, { context: `PATCH reorder (trip ${req.tripId})` });
  }
});

// PATCH /travel/trips/:tripId/items/bulk — { ids, status }: one status for many
// items, e.g. a bag and everything in it packed in one answer. All or nothing:
// an id not on this trip refuses the whole request.
router.patch("/bulk", async (req, res) => {
  const { ids, status } = req.body ?? {};
  if (!VALID_STATUSES.includes(status)) return res.status(400).json({ error: "Invalid status" });
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_ENTRIES || !ids.every(isId)) {
    return res.status(400).json({ error: `ids must be 1 to ${MAX_ENTRIES} item ids` });
  }
  const wanted = [...new Set(ids.map(Number))];

  try {
    const count = await prisma.tripItem.count({ where: { id: { in: wanted }, trip_id: req.tripId } });
    if (count !== wanted.length) return res.status(404).json({ error: "Item not found" });

    await prisma.tripItem.updateMany({ where: { id: { in: wanted }, trip_id: req.tripId }, data: { status } });
    res.json({ data: { ids: wanted, status } });
  } catch (err) {
    fail(res, err, { context: `PATCH bulk (trip ${req.tripId})` });
  }
});

// PATCH /travel/trips/:tripId/items/:itemId
router.patch("/:itemId", [
  param("itemId", "Invalid parameters").isInt(),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ error: errors.array()[0].msg });

  const { data, error } = normaliseTripItemInput(req.body, { partial: true });
  if (error) return res.status(400).json({ error });

  try {
    // The same ownership check POST does seventy lines above, which this had
    // not. The update answers with `include: { gear_item_rel: true }`, so an
    // unchecked id here did not merely link a stranger's gear — it returned
    // the whole row, `photo` (a base64 data URL of the item) included. Gear
    // ids are sequential, so walking them read out every account's kit.
    //
    // Only when an id is actually being set: null is "unlink", which owns
    // nothing, and routing it through this would 404 every detach.
    if (data.gear_item_id != null) {
      const gear = await prisma.gearItem.findFirst({
        where: { id: data.gear_item_id, user_id: req.user.id },
        select: { id: true },
      });
      if (!gear) return res.status(404).json({ error: "Gear item not found" });
    }
    if (data.bag_id != null) {
      const bag = await prisma.gearItem.findFirst({
        where: { id: data.bag_id, user_id: req.user.id },
        select: { id: true },
      });
      if (!bag) return res.status(404).json({ error: "Bag not found" });
    }

    const item = await prisma.tripItem.update({
      where: { id: parseInt(req.params.itemId, 10), trip_id: req.tripId },
      data,
      include: { gear_item_rel: true, bag_rel: TRIP_ITEM_BAG_SELECT },
    });
    res.json({ data: item });
  } catch (err) {
    fail(res, err, { context: `PATCH item ${req.params.itemId}`, notFound: "Item not found" });
  }
});

// DELETE /travel/trips/:tripId/items/:itemId
router.delete("/:itemId", param("itemId").isInt(), async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ error: "Invalid parameters" });

  try {
    await prisma.tripItem.delete({
      where: { id: parseInt(req.params.itemId, 10), trip_id: req.tripId },
    });
    res.json({ message: "Item deleted" });
  } catch (err) {
    fail(res, err, { context: `DELETE item ${req.params.itemId}`, notFound: "Item not found" });
  }
});

module.exports = router;
