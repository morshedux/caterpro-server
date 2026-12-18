import { Router } from "express";
import { z } from "zod";
import { col, users, toId } from "../db.js";
import { verifyToken, requireRole } from "../middleware/auth.js";
import { ah, validate, httpError, notify } from "../utils/helpers.js";

const router = Router();
router.use(verifyToken);

const phone = z
  .string()
  .trim()
  .regex(/^(\+?88)?01[3-9]\d{8}$/, "enter a valid Bangladeshi phone number");
const optionalUrl = z.union([z.string().trim().url("must be a valid URL"), z.literal("")]);

const profileSchema = z.object({
  name: z.string().trim().min(3, "must be at least 3 characters").max(60).optional(),
  image: optionalUrl.optional(),
  phone: z.union([phone, z.literal("")]).optional(),
  address: z.string().trim().max(200).optional(),
  bio: z.string().trim().max(400).optional(),
});

const businessSchema = z.object({
  name: z.string().trim().min(3, "business name is too short").max(80),
  description: z.string().trim().min(20, "describe your business in at least 20 characters").max(800),
  phone,
  address: z.string().trim().min(5).max(200),
  image: optionalUrl.optional().default(""),
  experience: z.coerce.number().int().min(0).max(80).optional().default(0),
});

const publicUser = (u) => ({
  _id: u._id,
  name: u.name,
  email: u.email,
  image: u.image,
  role: u.role || "customer",
  status: u.status || "active",
  phone: u.phone || "",
  address: u.address || "",
  bio: u.bio || "",
  business: u.business || null,
  createdAt: u.createdAt,
});

router.get(
  "/me",
  ah(async (req, res) => {
    const u = await users().findOne({ _id: req.user._id });
    res.json(publicUser(u));
  })
);

router.patch(
  "/me",
  validate(profileSchema.extend({ business: businessSchema.partial().optional() })),
  ah(async (req, res) => {
    const { business, ...profile } = req.valid;
    const set = { ...profile, updatedAt: new Date() };
    if (business) {
      if (req.user.role !== "manager") throw httpError(403, "Only catering managers have business profiles");
      for (const [k, v] of Object.entries(business)) set[`business.${k}`] = v;
    }
    const updated = await users().findOneAndUpdate({ _id: req.user._id }, { $set: set }, { returnDocument: "after" });
    if (business?.name) {
      await col("packages").updateMany({ managerId: req.user.id }, { $set: { managerName: business.name } });
    }
    res.json(publicUser(updated));
  })
);

/* Customers can apply to become a Catering Partner. Admin approval required. */
router.post(
  "/apply-manager",
  requireRole("customer"),
  validate(businessSchema),
  ah(async (req, res) => {
    const pending = await col("managerApplications").findOne({ userId: req.user.id, status: "pending" });
    if (pending) throw httpError(409, "You already have an application under review");
    const doc = {
      userId: req.user.id,
      userName: req.user.name,
      userEmail: req.user.email,
      userImage: req.user.image || "",
      business: req.valid,
      status: "pending",
      createdAt: new Date(),
    };
    await col("managerApplications").insertOne(doc);
    const admins = await users().find({ role: "admin" }, { projection: { _id: 1, email: 1 } }).toArray();
    await Promise.all(
      admins.map((a) =>
        notify(a, {
          message: `${req.user.name} applied to become a catering partner (${req.valid.name}).`,
          type: "info",
          link: "/dashboard/admin/managers",
        })
      )
    );
    res.status(201).json({ message: "Application submitted! We'll review it within 24 hours." });
  })
);

router.get(
  "/me/application",
  ah(async (req, res) => {
    const app = await col("managerApplications").findOne({ userId: req.user.id }, { sort: { createdAt: -1 } });
    res.json(app || null);
  })
);

export default router;
export { publicUser, toId };
