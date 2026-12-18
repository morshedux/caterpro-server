import { Router } from "express";
import { z } from "zod";
import { col, toId } from "../db.js";
import { verifyToken, requireRole } from "../middleware/auth.js";
import { ah, validate, httpError } from "../utils/helpers.js";

const router = Router();

/* Testimonials: latest high-rated reviews */
router.get(
  "/testimonials",
  ah(async (req, res) => {
    const items = await col("reviews")
      .find({ rating: { $gte: 4 } })
      .sort({ createdAt: -1 })
      .limit(9)
      .toArray();
    res.json(items);
  })
);

router.get(
  "/reviews/package/:id",
  ah(async (req, res) => {
    res.json(await col("reviews").find({ packageId: req.params.id }).sort({ createdAt: -1 }).limit(30).toArray());
  })
);

/* Newsletter & contact (stored for the admin) */
router.post(
  "/newsletter",
  validate(z.object({ email: z.string().trim().toLowerCase().email("enter a valid email") })),
  ah(async (req, res) => {
    await col("newsletter").updateOne(
      { email: req.valid.email },
      { $setOnInsert: { email: req.valid.email, createdAt: new Date() } },
      { upsert: true }
    );
    res.json({ message: "Subscribed! Watch your inbox for seasonal menus." });
  })
);

router.post(
  "/contact",
  validate(
    z.object({
      name: z.string().trim().min(2).max(60),
      email: z.string().trim().email(),
      subject: z.string().trim().min(3).max(120),
      message: z.string().trim().min(15, "message should be at least 15 characters").max(2000),
    })
  ),
  ah(async (req, res) => {
    await col("messages").insertOne({ ...req.valid, createdAt: new Date(), read: false });
    res.status(201).json({ message: "Thanks! Our team will reply within one business day." });
  })
);

/* ---------- Wishlist (customers) ---------- */
router.get(
  "/wishlist",
  verifyToken,
  ah(async (req, res) => {
    const items = await col("wishlist")
      .aggregate([
        { $match: { userId: req.user.id } },
        { $sort: { createdAt: -1 } },
        { $addFields: { pid: { $toObjectId: "$packageId" } } },
        { $lookup: { from: "packages", localField: "pid", foreignField: "_id", pipeline: [{ $project: { menuItems: 0 } }], as: "package" } },
        { $unwind: "$package" },
        { $replaceRoot: { newRoot: "$package" } },
      ])
      .toArray();
    res.json(items);
  })
);

router.get(
  "/wishlist/ids",
  verifyToken,
  ah(async (req, res) => {
    const items = await col("wishlist").find({ userId: req.user.id }, { projection: { packageId: 1 } }).toArray();
    res.json(items.map((i) => i.packageId));
  })
);

router.post(
  "/wishlist/:packageId",
  verifyToken,
  requireRole("customer"),
  ah(async (req, res) => {
    const _id = toId(req.params.packageId);
    if (!_id || !(await col("packages").findOne({ _id, deleted: { $ne: true } }))) throw httpError(404, "Package not found");
    await col("wishlist").updateOne(
      { userId: req.user.id, packageId: req.params.packageId },
      { $setOnInsert: { createdAt: new Date() } },
      { upsert: true }
    );
    res.json({ message: "Saved to wishlist" });
  })
);

router.delete(
  "/wishlist/:packageId",
  verifyToken,
  ah(async (req, res) => {
    await col("wishlist").deleteOne({ userId: req.user.id, packageId: req.params.packageId });
    res.json({ message: "Removed from wishlist" });
  })
);

/* ---------- Notifications ---------- */
router.get(
  "/notifications",
  verifyToken,
  ah(async (req, res) => {
    const [items, unread] = await Promise.all([
      col("notifications").find({ userId: req.user.id }).sort({ createdAt: -1 }).limit(20).toArray(),
      col("notifications").countDocuments({ userId: req.user.id, read: false }),
    ]);
    res.json({ items, unread });
  })
);

router.patch(
  "/notifications/read",
  verifyToken,
  ah(async (req, res) => {
    await col("notifications").updateMany({ userId: req.user.id, read: false }, { $set: { read: true } });
    res.json({ message: "ok" });
  })
);

export default router;
