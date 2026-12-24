const express = require("express");
const router = express.Router();
const { param, validationResult } = require("express-validator");
const { Prisma } = require("@prisma/client");
const { pythonServicePost, pythonServiceFailure } = require('../../utils/pythonService');

const auth = require("../../auth/verifyJWT");
const roleCheck = require("../../middlewares/roleCheck");
const prisma = require("../../prisma/client");
const { fail, error: sendError, paginate, sendList } = require("../../utils/apiResponse");
const { sumCounts } = require("../../utils/bulkCounts");
const { normaliseTripInput } = require("../../utils/travel/tripInput");
const { FORECAST_FIELDS, changesForecast, forecastedFor } = require("../../utils/travel/tripWeather");
const { TRIP_ITEM_BAG_SELECT, bagsOfTripItems } = require("../../utils/travel/tripBags");
const { recomputeGearReviewStatus } = require("../../utils/reviewStatus");

router.use(auth);

// GET /travel/trips/weather-pending — trips needing weather sync (SYSTEM only)
router.get("/weather-pending", roleCheck(["SYSTEM"]), async (_req, res) => {
  try {
    const now = new Date();
    // Shorter than the daily run on purpose: python-crohn asks at 04:00 and
    // stores the forecasts a little after, so at 24 hours the row was seconds
    // too young at the next run and every second run skipped it. 20 hours also
    // clears the 23 hour day when summer time starts.
    const staleThreshold = new Date(now.getTime() - 20 * 60 * 60 * 1000);
    const trips = await prisma.trip.findMany({
      where: {
        destination: { not: null },
        start_date: { not: null },
        end_date: { not: null },
        OR: [
          { weather_data: { equals: Prisma.DbNull } },
          {
            end_date: { gte: now },
            OR: [
              { weather_updated_at: null },
              { weather_updated_at: { lt: staleThreshold } },
            ],
          },
        ],
      },
      select: { id: true, destination: true, start_date: true, end_date: true },
    });
    res.json(trips);
  } catch (err) {
    fail(res, err, { context: "GET weather-pending" });
  }
});

// POST /travel/trips/sync-weather — proxy to Python trip weather sync (ADMIN only)
router.post("/sync-weather", roleCheck(["ADMIN"]), async (_req, res) => {
  try {
    await pythonServicePost(`/sync-trip-weather`, {}, { timeout: 300000 });
    res.status(200).json({ status: "success" });
  } catch (err) {
    // Not `fail`: that answers 500 for everything, which reported the sync
    // service's own rejection as a fault in this API.
    // Never the whole error: an axios error carries its request config, and
    // with it `Authorization: Bearer <SCRAPER_TOKEN>`.
    console.error(`[${new Date().toISOString()}] POST sync-weather`, err.response?.status ?? err.message);
    const { status, message } = pythonServiceFailure(err);
    sendError(res, status, message);
  }
});

// How many trips one bulk call may carry, and how many updates share a
// transaction. The body limit is 10MB and the connection pool is 30, so an
// unbounded Promise.all over the whole payload would open hundreds of
// concurrent updates and exhaust the pool. Chunking also means a failure
// halfway leaves whole chunks applied rather than an arbitrary subset.
const BULK_MAX_TRIPS = 500;
const BULK_CHUNK = 25;

// PATCH /travel/trips/weather/bulk — store weather blobs from Python cron (SYSTEM only)
router.patch("/weather/bulk", roleCheck(["SYSTEM"]), async (req, res) => {
  const updates = req.body; // [{ id, weather_data, destination?, start_date?, end_date? }]
  if (!Array.isArray(updates) || updates.length === 0) {
    return res.status(400).json({ error: "Expected non-empty array of { id, weather_data }" });
  }
  if (updates.length > BULK_MAX_TRIPS) {
    return res.status(400).json({ error: `Too many trips in one call — send at most ${BULK_MAX_TRIPS}` });
  }
  if (!updates.every((u) => u && Number.isInteger(u.id))) {
    return res.status(400).json({ error: "Every entry needs an integer id" });
  }
  const targets = updates.map(forecastedFor);
  const malformed = targets.find((target) => target.error);
  if (malformed) return res.status(400).json({ error: malformed.error });

  // updateMany, so a trip deleted since weather-pending was read is skipped
  // rather than failing everything after it: the sync spends minutes on
  // Open-Meteo between that read and this PATCH, and `update` throws P2025 for
  // a missing id, which rolled back the whole chunk and stopped the loop. A trip
  // whose place or days changed in those minutes is skipped the same way, and
  // stays due: the edit already cleared its forecast (THO-1324).
  const now = new Date();
  let updated = 0;
  try {
    for (let i = 0; i < updates.length; i += BULK_CHUNK) {
      const chunk = updates.slice(i, i + BULK_CHUNK);
      const results = await prisma.$transaction(
        chunk.map(({ id, weather_data }, j) =>
          prisma.trip.updateMany({
            where: { id, ...targets[i + j].where },
            data: { weather_data, weather_updated_at: now },
          })
        )
      );
      updated += sumCounts(results);
    }
    // `skipped` is additive; python-crohn only checks the status code.
    res.json({ ok: true, updated, skipped: updates.length - updated });
  } catch (err) {
    // Say how far it got: the caller is a cron job that can retry the rest.
    console.error(`[${new Date().toISOString()}] PATCH weather/bulk failed after ${updated}/${updates.length}`, err);
    res.status(500).json({ error: "Bulk weather update failed", updated });
  }
});

router.use(roleCheck(["USER", "ADMIN"]));

// GET /travel/trips — list user's trips
router.get("/", async (req, res) => {
  // travel-bag reads one page and never asks for the next, so the default is the cap.
  // shortcut: past 500 trips the tail is still cut (newest kept), upgrade by paging the client.
  const { take, skip } = paginate(req, { defaultLimit: 500, maxLimit: 500 });
  try {
    const where = { user_id: req.user.id };
    const [trips, total] = await Promise.all([
      prisma.trip.findMany({
        where,
        orderBy: [{ start_date: "desc" }, { created_at: "desc" }, { id: "asc" }],
        take,
        skip,
        include: {
          items: {
            // id/name/fill_level feed the refill tasks on the to-do page, which
            // works off this list rather than fetching each trip in full.
            include: { gear_item_rel: { select: { id: true, name: true, fill_level: true, dimensions: true, review_status: true } } },
          },
          todos: { orderBy: [{ done: "asc" }, { sort_order: "asc" }, { created_at: "asc" }] },
          reviews: { select: { trip_item_id: true } },
          trip_review: {
            select: {
              culture_rating: true, food_rating: true, fun_rating: true,
              // Feeds the "forgotten gear" signal in the gear closet
              missing_gear_item_ids: true, missing_note: true,
            },
          },
        },
      }),
      prisma.trip.count({ where }),
    ]);
    sendList(res, trips, { total, take, skip });
  } catch (err) {
    fail(res, err, { context: "GET trips" });
  }
});

// POST /travel/trips — create trip
router.post("/", async (req, res) => {
  const { data, error } = normaliseTripInput(req.body);
  if (error) return res.status(400).json({ error });

  try {
    const trip = await prisma.trip.create({ data: { ...data, user_id: req.user.id } });
    res.status(201).json({ data: trip });
  } catch (err) {
    fail(res, err, { context: "POST trip" });
  }
});

// GET /travel/trips/:id — get trip with items, todos and reviews
router.get("/:id", param("id").isInt(), async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ error: "Invalid id" });

  try {
    const trip = await prisma.trip.findFirst({
      where: { id: parseInt(req.params.id), user_id: req.user.id },
      include: {
        items: {
          include: {
            gear_item_rel: true,
            // No photo here: it would go out once per item in the bag. The bag's
            // photo comes once, in `bags` below (THO-1086).
            bag_rel: TRIP_ITEM_BAG_SELECT,
          },
          orderBy: [{ sort_order: "asc" }, { created_at: "asc" }],
        },
        reviews: { orderBy: { created_at: "asc" } },
        trip_review: true,
        todos: { orderBy: [{ done: "asc" }, { sort_order: "asc" }, { created_at: "asc" }] },
      },
    });
    if (!trip) return res.status(404).json({ error: "Trip not found" });
    // Additive: `bags` is new, and `bag_rel` lost only its photo (THO-1086).
    res.json({ data: { ...trip, bags: await bagsOfTripItems(prisma, req.user.id, trip.items) } });
  } catch (err) {
    fail(res, err, { context: `GET trip ${req.params.id}` });
  }
});

// PATCH /travel/trips/:id — update trip metadata
router.patch("/:id", param("id").isInt(), async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ error: "Invalid id" });

  const { data, error } = normaliseTripInput(req.body, { partial: true });
  if (error) return res.status(400).json({ error });
  const tripId = parseInt(req.params.id, 10);

  try {
    // A partial date update has to be checked against the other half already
    // on the trip. Keep the lookup scoped to the caller, just like the write,
    // so an absent trip and somebody else's trip both answer 404.
    if (FORECAST_FIELDS.some((field) => field in data)) {
      const existing = await prisma.trip.findFirst({
        where: { id: tripId, user_id: req.user.id },
        select: { destination: true, start_date: true, end_date: true },
      });
      if (!existing) return res.status(404).json({ error: "Trip not found" });

      const startDate = 'start_date' in data ? data.start_date : existing.start_date;
      const endDate = 'end_date' in data ? data.end_date : existing.end_date;
      if (startDate && endDate && endDate < startDate) {
        return res.status(400).json({ error: "The trip ends before it starts" });
      }

      // No forecast rather than one for the old place or days. It also makes the
      // trip due at the next sync, which skips a finished trip that has one.
      if (changesForecast(existing, data)) {
        data.weather_data = Prisma.DbNull;
        data.weather_updated_at = null;
      }
    }

    // user_id in the where does the authorising: a trip that isn't the caller's
    // simply doesn't match, and Prisma reports that the same way as a trip that
    // doesn't exist.
    const trip = await prisma.trip.update({
      where: { id: tripId, user_id: req.user.id },
      data,
    });
    res.json({ data: trip });
  } catch (err) {
    fail(res, err, { context: `PATCH trip ${req.params.id}`, notFound: "Trip not found" });
  }
});

// DELETE /travel/trips/:id — delete trip (cascades items, todos, reviews)
router.delete("/:id", param("id").isInt(), async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ error: "Invalid id" });

  try {
    const tripId = parseInt(req.params.id, 10);
    // The cascade removes the trip's reviews, and a gear item's status is stored
    // on its row (THO-1316): without a recompute a deleted trip kept flagging or
    // locking gear. The ids are read before the delete, while the reviews still
    // exist, and recomputed after it, on tx so they see the delete. One at a
    // time and in id order, so two deletes touching shared gear cannot deadlock.
    await prisma.$transaction(async (tx) => {
      const reviewed = await tx.itemReview.findMany({
        where: { trip_id: tripId, gear_item_id: { not: null } },
        select: { gear_item_id: true },
        distinct: ["gear_item_id"],
        orderBy: { gear_item_id: "asc" },
      });
      await tx.trip.delete({ where: { id: tripId, user_id: req.user.id } });
      for (const { gear_item_id } of reviewed) await recomputeGearReviewStatus(gear_item_id, tx);
    }, { timeout: 30000 });
    res.json({ message: "Trip deleted" });
  } catch (err) {
    fail(res, err, { context: `DELETE trip ${req.params.id}`, notFound: "Trip not found" });
  }
});

// POST /travel/trips/:id/duplicate — clone trip with all items
router.post("/:id/duplicate", param("id").isInt(), async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ error: "Invalid id" });

  const sourceId = parseInt(req.params.id, 10);
  try {
    const source = await prisma.trip.findFirst({
      where: { id: sourceId, user_id: req.user.id },
      include: { items: { orderBy: [{ sort_order: "asc" }, { created_at: "asc" }] } },
    });
    if (!source) return res.status(404).json({ error: "Trip not found" });

    // One nested create, so a failure halfway cannot leave an empty "Copy of"
    // behind — which is what a trip created first and filled in a second
    // transaction did. The bag each item was packed in comes along too: it is
    // the caller's own gear, the same as gear_item_id, and dropping it unpacked
    // every bag in the copy.
    const newTrip = await prisma.trip.create({
      data: {
        user_id: req.user.id,
        name: `Copy of ${source.name}`.slice(0, 200),
        destination: source.destination,
        notes: source.notes,
        tags: source.tags,
        items: {
          create: source.items.map((item) => ({
            name: item.name,
            category: item.category,
            status: item.status,
            note: item.note,
            url: item.url,
            sort_order: item.sort_order,
            gear_item_id: item.gear_item_id,
            bag_id: item.bag_id,
            worn: item.worn,
            per_day: item.per_day,
          })),
        },
      },
    });

    res.status(201).json({ data: newTrip });
  } catch (err) {
    fail(res, err, { context: `POST duplicate trip ${sourceId}` });
  }
});

module.exports = router;
