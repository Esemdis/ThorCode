const express = require("express");
const router = express.Router({ mergeParams: true });
const { body, param, validationResult } = require("express-validator");
const { Prisma } = require("@prisma/client");

const auth = require("../../auth/verifyJWT");
const roleCheck = require("../../middlewares/roleCheck");
const ownsTrip = require("../../middlewares/ownsTrip");
const prisma = require("../../prisma/client");
const { fail } = require("../../utils/apiResponse");
const { recomputeGearReviewStatus } = require("../../utils/reviewStatus");
const { NOTE_MAX_LENGTH, text } = require("../../utils/travel/fields");

router.use(auth);
router.use(roleCheck(["USER", "ADMIN"]));
router.use(ownsTrip);

// Takes the trip item's row lock for the rest of the transaction. Scoped to the
// trip, so an item id from someone else's trip locks nothing; the read after it
// answers 404. Uses the transaction's client only: a call on the global client
// inside the callback runs on another connection and waits on this very lock.
function lockTripItem(tx, itemId, tripId) {
  return tx.$queryRaw(Prisma.sql`SELECT id FROM "TripItem" WHERE id = ${itemId} AND trip_id = ${tripId} FOR UPDATE`);
}

const VALID_USAGE = ["NEVER", "SOMETIMES", "OFTEN"];
const VALID_VERDICTS = ["KEEP", "REPLACE", "DITCH"];
const VALID_QUANTITIES = ["TOO_FEW", "RIGHT", "TOO_MANY"];

// GET /travel/trips/:tripId/reviews — all reviews for a trip
router.get("/", async (req, res) => {
  try {
    const reviews = await prisma.itemReview.findMany({
      where: { trip_id: req.tripId },
      orderBy: { created_at: "asc" },
    });
    res.json({ data: reviews });
  } catch (err) {
    fail(res, err, { context: `GET reviews (trip ${req.tripId})` });
  }
});

// POST /travel/trips/:tripId/reviews — create/update the review for one trip item.
// Body: { trip_item_id, usage, rating, verdict, quantity?, note?, add_to_gear? }
// add_to_gear: for ad-hoc items, also create a gear catalog entry and link it.
router.post(
  "/",
  [
    body("trip_item_id").isInt(),
    body("usage").optional({ nullable: true }).isIn(VALID_USAGE),
    body("rating").optional({ nullable: true }).isInt({ min: 1, max: 5 }),
    body("verdict").isIn(VALID_VERDICTS),
    body("quantity").optional({ nullable: true }).isIn(VALID_QUANTITIES),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ error: errors.array()[0].msg });

    const { usage, rating, verdict, quantity, add_to_gear } = req.body;
    const itemId = parseInt(req.body.trip_item_id, 10);
    // Checked before the item is read, so a refused note writes nothing and
    // opens no transaction.
    const note = text(req.body.note, NOTE_MAX_LENGTH);
    if (note === undefined) {
      return res.status(400).json({ error: `note must be text of at most ${NOTE_MAX_LENGTH} characters` });
    }
    try {
      // One transaction, with the trip item's row locked first. Two submits of
      // one review (a double tap, a retry, two tabs) each read the item as not
      // yet in the catalog and each created a gear row; the second link
      // orphaned the first (THO-1113). A transaction alone does not stop that
      // under READ COMMITTED: the lock makes the second submit wait, then
      // re-read the item already linked. It also serialises the upsert, so two
      // first-time submits no longer race on (trip_id, trip_item_id).
      const result = await prisma.$transaction(async (tx) => {
        await lockTripItem(tx, itemId, req.tripId);
        // The item's own fields are needed below, so this read does double duty
        // as the check that it belongs to this (already-owned) trip.
        const item = await tx.tripItem.findFirst({ where: { id: itemId, trip_id: req.tripId } });
        if (!item) return { notFound: true };

        let gearItemId = item.gear_item_id;
        let createdGearItem = null;
        if (!gearItemId && add_to_gear) {
          createdGearItem = await tx.gearItem.create({
            data: {
              user_id: req.user.id,
              name: item.name,
              category: item.category,
              url: item.url,
              worn: item.worn,
            },
          });
          gearItemId = createdGearItem.id;
          await tx.tripItem.update({
            where: { id: item.id },
            data: { gear_item_id: gearItemId },
          });
        }

        const reviewData = {
          usage: usage || null,
          rating: rating != null ? parseInt(rating) : null,
          verdict,
          quantity: quantity || null,
          note,
          item_name: item.name,
          gear_item_id: gearItemId,
        };
        const review = await tx.itemReview.upsert({
          where: { trip_id_trip_item_id: { trip_id: req.tripId, trip_item_id: item.id } },
          create: {
            user_id: req.user.id,
            trip_id: req.tripId,
            trip_item_id: item.id,
            ...reviewData,
          },
          update: reviewData,
        });

        let gearItem = null;
        if (gearItemId) gearItem = await recomputeGearReviewStatus(gearItemId, tx);
        return { review, gearItem, createdGearItem };
      });

      if (result.notFound) return res.status(404).json({ error: "Trip item not found" });
      const { review, gearItem, createdGearItem } = result;
      res.status(201).json({ data: { review, gear_item: gearItem, created_gear_item: createdGearItem } });
    } catch (err) {
      fail(res, err, { context: `POST review (trip ${req.tripId})` });
    }
  }
);

// POST /travel/trips/:tripId/reviews/essential — mark an item as always essential.
// Locks the gear item in immediately, skipping the 3-trip streak. Creates a gear
// catalog entry first if the trip item is ad-hoc.
router.post("/essential", body("trip_item_id").isInt(), async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ error: errors.array()[0].msg });

  const itemId = parseInt(req.body.trip_item_id, 10);
  try {
    // Same lock as a review, for the same reason: two taps each created a
    // catalog entry for one ad-hoc item (THO-1113).
    const result = await prisma.$transaction(async (tx) => {
      await lockTripItem(tx, itemId, req.tripId);
      const item = await tx.tripItem.findFirst({ where: { id: itemId, trip_id: req.tripId } });
      if (!item) return { notFound: true };

      let createdGearItem = null;
      let gearItemId = item.gear_item_id;
      if (!gearItemId) {
        createdGearItem = await tx.gearItem.create({
          data: {
            user_id: req.user.id,
            name: item.name,
            category: item.category,
            url: item.url,
            worn: item.worn,
            essential: true,
            review_status: "LOCKED",
          },
        });
        gearItemId = createdGearItem.id;
        await tx.tripItem.update({
          where: { id: item.id },
          data: { gear_item_id: gearItemId },
        });
      } else {
        await tx.gearItem.update({
          where: { id: gearItemId, user_id: req.user.id },
          data: { essential: true },
        });
      }

      const gearItem = await recomputeGearReviewStatus(gearItemId, tx);
      return { gearItem, createdGearItem, tripItemId: item.id };
    });

    if (result.notFound) return res.status(404).json({ error: "Trip item not found" });
    const { gearItem, createdGearItem, tripItemId } = result;
    res.status(201).json({ data: { gear_item: gearItem, created_gear_item: createdGearItem, trip_item_id: tripItemId } });
  } catch (err) {
    fail(res, err, { context: `POST essential (trip ${req.tripId})`, notFound: "Gear item not found" });
  }
});

// DELETE /travel/trips/:tripId/reviews/:reviewId — remove a review (re-opens the item)
router.delete("/:reviewId", param("reviewId").isInt(), async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ error: "Invalid id" });

  try {
    // delete() hands back the row it removed, so the gear item it pointed at can
    // still be recomputed afterwards without having looked it up first.
    const review = await prisma.itemReview.delete({
      where: { id: parseInt(req.params.reviewId, 10), trip_id: req.tripId },
    });

    let gearItem = null;
    if (review.gear_item_id) gearItem = await recomputeGearReviewStatus(review.gear_item_id);
    res.json({ message: "Review deleted", data: { gear_item: gearItem } });
  } catch (err) {
    fail(res, err, { context: `DELETE review ${req.params.reviewId}`, notFound: "Review not found" });
  }
});

module.exports = router;
