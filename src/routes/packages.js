import { Router } from "express";
import { z } from "zod";
import { col, users, toId, ObjectId } from "../db.js";
import { verifyToken, requireRole } from "../middleware/auth.js";
import { ah, validate, httpError, escapeRegex, pageParams } from "../utils/helpers.js";

const router = Router();

const menuItemSchema = z.object({
  _id: z.string().optional(),
  name: z.string().trim().min(2, "menu item name is too short").max(80),
  description: z.string().trim().min(5, "menu item description is too short").max(300),
  foodCategory: z.enum(["Appetizer", "Main Course", "Side Dish", "Dessert", "Beverage", "Salad", "Soup"]),
  image: z.union([z.string().trim().url(), z.literal("")]).optional().default(""),
});

const packageSchema = z.object({
  name: z.string().trim().min(4, "must be at least 4 characters").max(100),
  description: z.string().trim().min(30, "must be at least 30 characters").max(2000),
  category: z.string().trim().min(2),
  image: z.string().trim().url("must be a valid image URL"),
  gallery: z.array(z.string().trim().url()).max(6).optional().default([]),
  pricePerPerson: z.coerce.number().int("must be a whole number").min(50, "minimum 50 BDT").max(20000),
  minGuests: z.coerce.number().int().min(10, "minimum 10 guests").max(2000),
  menuItems: z.array(menuItemSchema).min(3, "add at least 3 menu items").max(40),
  additionalInfo: z.string().trim().max(1500).optional().default(""),
  serviceIncludes: z.array(z.string().trim().min(2).max(80)).max(12).optional().default([]),
  visibility: z.enum(["public", "hidden"]).optional().default("public"),
});

const normaliseMenu = (items) =>
  items.map((m) => ({ ...m, _id: m._id && ObjectId.isValid(m._id) ? m._id : new ObjectId().toString() }));

const managerProjection = { name: 1, email: 1, image: 1, business: 1, phone: 1, status: 1 };

/** Public listing: search, category / price filters, sort and pagination done in MongoDB */
router.get(
  "/",
  ah(async (req, res) => {
    const { search = "", category, minPrice, maxPrice, sort, featured } = req.query;
    const { page, limit, skip } = pageParams(req.query, 9);
    const filter = { visibility: "public", deleted: { $ne: true } };
    if (search.trim()) filter.name = { $regex: escapeRegex(search.trim()), $options: "i" };
    if (category && category !== "all") filter.category = { $in: String(category).split(",") };
    if (minPrice || maxPrice) {
      filter.pricePerPerson = {};
      if (Number(minPrice)) filter.pricePerPerson.$gte = Number(minPrice);
      if (Number(maxPrice)) filter.pricePerPerson.$lte = Number(maxPrice);
    }
    if (featured === "true") filter.featured = true;

    const sortMap = {
      price_asc: { pricePerPerson: 1, _id: 1 },
      price_desc: { pricePerPerson: -1, _id: 1 },
      rating: { rating: -1, _id: 1 },
      newest: { createdAt: -1, _id: 1 },
    };

    const [result] = await col("packages")
      .aggregate([
        { $match: filter },
        {
          $facet: {
            items: [
              { $sort: sortMap[sort] || sortMap.newest },
              { $skip: skip },
              { $limit: limit },
              { $project: { menuItems: 0, gallery: 0 } },
            ],
            total: [{ $count: "n" }],
          },
        },
      ])
      .toArray();

    const total = result.total[0]?.n || 0;
    res.json({ items: result.items, total, page, limit, totalPages: Math.ceil(total / limit) });
  })
);

/** Featured packages for the home page (falls back to top rated) */
router.get(
  "/featured",
  ah(async (req, res) => {
    const base = { visibility: "public", deleted: { $ne: true } };
    let items = await col("packages")
      .find({ ...base, featured: true }, { projection: { menuItems: 0 } })
      .sort({ rating: -1 })
      .limit(6)
      .toArray();
    if (items.length < 6) {
      const more = await col("packages")
        .find({ ...base, _id: { $nin: items.map((i) => i._id) } }, { projection: { menuItems: 0 } })
        .sort({ rating: -1, createdAt: -1 })
        .limit(6 - items.length)
        .toArray();
      items = items.concat(more);
    }
    res.json(items);
  })
);

/** Price bounds used by the filter slider */
router.get(
  "/meta/price-range",
  ah(async (req, res) => {
    const [r] = await col("packages")
      .aggregate([
        { $match: { visibility: "public", deleted: { $ne: true } } },
        { $group: { _id: null, min: { $min: "$pricePerPerson" }, max: { $max: "$pricePerPerson" } } },
      ])
      .toArray();
    res.json({ min: r?.min || 0, max: r?.max || 0 });
  })
);

/** Package details with manager / business info and reviews */
router.get(
  "/:id",
  ah(async (req, res) => {
    const _id = toId(req.params.id);
    if (!_id) throw httpError(400, "Invalid package id");
    const pkg = await col("packages").findOne({ _id, deleted: { $ne: true } });
    if (!pkg) throw httpError(404, "Package not found");
    // hidden packages are still readable for existing booking context, flagged for UI
    const [manager, category, reviews, bookingsCount] = await Promise.all([
      users().findOne({ _id: toId(pkg.managerId) }, { projection: managerProjection }),
      col("categories").findOne({ slug: pkg.category }),
      col("reviews").find({ packageId: pkg._id.toString() }).sort({ createdAt: -1 }).limit(10).toArray(),
      col("bookings").countDocuments({ packageId: pkg._id.toString(), status: "completed" }),
    ]);
    res.json({ ...pkg, manager, categoryInfo: category, reviews, completedEvents: bookingsCount });
  })
);

/* ---------- Manager CRUD (own packages only) ---------- */

router.post(
  "/",
  verifyToken,
  requireRole("manager"),
  validate(packageSchema),
  ah(async (req, res) => {
    const data = req.valid;
    if (!(await col("categories").findOne({ slug: data.category }))) throw httpError(400, "Unknown category");
    const doc = {
      ...data,
      menuItems: normaliseMenu(data.menuItems),
      managerId: req.user.id,
      managerName: req.user.name,
      rating: 0,
      reviewCount: 0,
      featured: false,
      deleted: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const { insertedId } = await col("packages").insertOne(doc);
    res.status(201).json({ ...doc, _id: insertedId });
  })
);

router.patch(
  "/:id",
  verifyToken,
  requireRole("manager", "admin"),
  validate(packageSchema.partial().extend({ featured: z.boolean().optional() })),
  ah(async (req, res) => {
    const _id = toId(req.params.id);
    const pkg = _id && (await col("packages").findOne({ _id, deleted: { $ne: true } }));
    if (!pkg) throw httpError(404, "Package not found");
    if (req.user.role === "manager" && pkg.managerId !== req.user.id) {
      throw httpError(403, "You can only edit your own packages");
    }
    const update = { ...req.valid, updatedAt: new Date() };
    if (req.user.role !== "admin") delete update.featured;
    if (update.menuItems) update.menuItems = normaliseMenu(update.menuItems);
    if (update.category && !(await col("categories").findOne({ slug: update.category }))) {
      throw httpError(400, "Unknown category");
    }
    const updated = await col("packages").findOneAndUpdate({ _id }, { $set: update }, { returnDocument: "after" });
    res.json(updated);
  })
);

/**
 * Delete: packages with bookings are soft-deleted (hidden + flagged) so booking
 * history stays intact — bookings also keep a snapshot of the package.
 */
router.delete(
  "/:id",
  verifyToken,
  requireRole("manager", "admin"),
  ah(async (req, res) => {
    const _id = toId(req.params.id);
    const pkg = _id && (await col("packages").findOne({ _id, deleted: { $ne: true } }));
    if (!pkg) throw httpError(404, "Package not found");
    if (req.user.role === "manager" && pkg.managerId !== req.user.id) {
      throw httpError(403, "You can only delete your own packages");
    }
    const id = pkg._id.toString();
    const active = await col("bookings").countDocuments({
      packageId: id,
      status: { $in: ["pending", "confirmed", "preparation", "in_progress"] },
    });
    if (active) throw httpError(409, `This package has ${active} active booking(s). Finish or reject them first.`);
    const hasHistory = await col("bookings").countDocuments({ packageId: id });
    if (hasHistory) {
      await col("packages").updateOne(
        { _id },
        { $set: { deleted: true, visibility: "hidden", deletedAt: new Date(), deletedBy: req.user.role } }
      );
    } else {
      await col("packages").deleteOne({ _id });
    }
    await col("wishlist").deleteMany({ packageId: id });
    res.json({ message: "Package deleted", archived: Boolean(hasHistory) });
  })
);

export default router;
