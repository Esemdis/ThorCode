const express = require("express");
const router = express.Router();
const { param, validationResult } = require("express-validator");

const auth = require("../../auth/verifyJWT");
const roleCheck = require("../../middlewares/roleCheck");
const prisma = require("../../prisma/client");
const { fail, paginate, sendList } = require("../../utils/apiResponse");
const { normaliseWishlistInput } = require("../../utils/travel/wishlistInput");

router.use(auth);

// The SYSTEM machine token reads the keywords and nothing else here (THO-1104).
// It used to pass a router-wide check, and every other route keys on
// req.user.id, which on a service token names no traveller: it could list,
// create, edit and delete wishlist items under that id. So /keywords is
// registered before the router-wide check, with its own, and the rest are
// limited to people.

// GET /travel/wishlist/keywords — all unique keywords from non-bought items (for RSS watcher)
router.get("/keywords", roleCheck(["USER", "ADMIN", "SYSTEM"]), async (req, res) => {
  try {
    const where = req.user.role === "SYSTEM"
      ? { bought: false }
      : { user_id: req.user.id, bought: false };
    const items = await prisma.travelWishlistItem.findMany({
      where,
      select: { keywords: true },
    });
    const unique = [...new Set(items.flatMap((i) => i.keywords))].sort();
    res.json({ data: unique });
  } catch (err) {
    fail(res, err, { context: "GET wishlist keywords" });
  }
});

router.use(roleCheck(["USER", "ADMIN"]));

// GET /travel/wishlist
router.get("/", async (req, res) => {
  const { take, skip } = paginate(req, { defaultLimit: 500, maxLimit: 500 });
  try {
    const where = { user_id: req.user.id };
    const [items, total] = await Promise.all([
      prisma.travelWishlistItem.findMany({
        where,
        orderBy: [{ bought: "asc" }, { category: "asc" }, { name: "asc" }, { id: "asc" }],
        take,
        skip,
      }),
      prisma.travelWishlistItem.count({ where }),
    ]);
    sendList(res, items, { total, take, skip });
  } catch (err) {
    fail(res, err, { context: "GET wishlist" });
  }
});

// POST /travel/wishlist
router.post("/", async (req, res) => {
  const { data, error } = normaliseWishlistInput(req.body);
  if (error) return res.status(400).json({ error });

  try {
    const item = await prisma.travelWishlistItem.create({
      data: {
        user_id: req.user.id,
        ...data,
      },
    });
    res.status(201).json({ data: item });
  } catch (err) {
    fail(res, err, { context: "POST wishlist" });
  }
});

// PATCH /travel/wishlist/:id
router.patch("/:id", param("id").isInt(), async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ error: "Invalid id" });

  const { data, error } = normaliseWishlistInput(req.body, { partial: true });
  if (error) return res.status(400).json({ error });
  const bought = data.bought;

  const id = parseInt(req.params.id, 10);
  try {
    // Ticking "bought" moves the item into the gear closet, but only on the
    // transition. The transition is taken with a conditional write rather than
    // read and then compared: two ticks in flight at once — a double tap, two
    // devices — both read "not bought" and each added the item to the gear
    // closet. The second conditional write waits on the first's row lock and
    // then matches nothing. One transaction, so the item is never marked bought
    // without its gear row, or the other way round.
    const item = await prisma.$transaction(async (tx) => {
      let becameBought = false;
      if (bought !== undefined && Boolean(bought)) {
        const { count } = await tx.travelWishlistItem.updateMany({
          where: { id, user_id: req.user.id, bought: false },
          data: { bought: true },
        });
        becameBought = count === 1;
      }

      const updated = await tx.travelWishlistItem.update({
        where: { id, user_id: req.user.id },
        data,
      });

      if (becameBought) {
        await tx.gearItem.create({
          data: {
            user_id: req.user.id,
            name: updated.name,
            brand: updated.brand || null,
            model: updated.model || null,
            category: updated.category || null,
            url: updated.url || null,
            notes: updated.notes || null,
            dimensions: updated.dimensions || null,
            tags: updated.keywords || [],
            worn: false,
          },
        });
      }
      return updated;
    });

    res.json({ data: item });
  } catch (err) {
    fail(res, err, { context: `PATCH wishlist ${req.params.id}`, notFound: "Item not found" });
  }
});

// DELETE /travel/wishlist/:id
router.delete("/:id", param("id").isInt(), async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ error: "Invalid id" });

  try {
    await prisma.travelWishlistItem.delete({
      where: { id: parseInt(req.params.id, 10), user_id: req.user.id },
    });
    res.json({ message: "Item deleted" });
  } catch (err) {
    fail(res, err, { context: `DELETE wishlist ${req.params.id}`, notFound: "Item not found" });
  }
});

module.exports = router;
