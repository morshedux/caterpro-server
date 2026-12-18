import { Router } from "express";
import { z } from "zod";
import { col, toId } from "../db.js";
import { verifyToken, isAdmin } from "../middleware/auth.js";
import { ah, validate, slugify, httpError } from "../utils/helpers.js";

const router = Router();

const categorySchema = z.object({
  name: z.string().trim().min(3, "must be at least 3 characters").max(60),
  description: z.string().trim().min(10, "must be at least 10 characters").max(400),
  image: z.string().trim().url("must be a valid URL"),
  icon: z.string().trim().max(40).optional().default("utensils"),
});

// Public: list categories with number of visible packages in each
router.get(
  "/",
  ah(async (req, res) => {
    const categories = await col("categories")
      .aggregate([
        {
          $lookup: {
            from: "packages",
            let: { slug: "$slug" },
            pipeline: [
              { $match: { $expr: { $eq: ["$category", "$$slug"] }, visibility: "public", deleted: { $ne: true } } },
              { $count: "n" },
            ],
            as: "pkg",
          },
        },
        { $addFields: { packageCount: { $ifNull: [{ $first: "$pkg.n" }, 0] } } },
        { $project: { pkg: 0 } },
        { $sort: { createdAt: 1 } },
      ])
      .toArray();
    res.json(categories);
  })
);

router.post(
  "/",
  verifyToken,
  isAdmin,
  validate(categorySchema),
  ah(async (req, res) => {
    const slug = slugify(req.valid.name);
    if (await col("categories").findOne({ slug })) throw httpError(409, "A category with this name already exists");
    const doc = { ...req.valid, slug, createdAt: new Date() };
    const { insertedId } = await col("categories").insertOne(doc);
    res.status(201).json({ ...doc, _id: insertedId });
  })
);

router.patch(
  "/:id",
  verifyToken,
  isAdmin,
  validate(categorySchema.partial()),
  ah(async (req, res) => {
    const _id = toId(req.params.id);
    if (!_id) throw httpError(400, "Invalid category id");
    // slug stays stable so packages keep their reference
    const result = await col("categories").findOneAndUpdate(
      { _id },
      { $set: { ...req.valid, updatedAt: new Date() } },
      { returnDocument: "after" }
    );
    if (!result) throw httpError(404, "Category not found");
    res.json(result);
  })
);

router.delete(
  "/:id",
  verifyToken,
  isAdmin,
  ah(async (req, res) => {
    const _id = toId(req.params.id);
    const cat = _id && (await col("categories").findOne({ _id }));
    if (!cat) throw httpError(404, "Category not found");
    const inUse = await col("packages").countDocuments({ category: cat.slug, deleted: { $ne: true } });
    if (inUse) throw httpError(409, `This category is used by ${inUse} package(s). Reassign them first.`);
    await col("categories").deleteOne({ _id });
    res.json({ message: "Category deleted" });
  })
);

export default router;
