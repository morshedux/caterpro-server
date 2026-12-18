import { Router } from "express";
import { z } from "zod";
import { col, users, toId } from "../db.js";
import { verifyToken, requireRole } from "../middleware/auth.js";
import { ah, validate, httpError, notify, pageParams, escapeRegex } from "../utils/helpers.js";
import { publicUser } from "./users.js";

const router = Router();
router.use(verifyToken, requireRole("admin"));

/* ---------------- Catering managers ---------------- */

router.get(
  "/managers",
  ah(async (req, res) => {
    const match = { role: "manager" };
    if (req.query.search) {
      const rx = { $regex: escapeRegex(req.query.search), $options: "i" };
      match.$or = [{ name: rx }, { email: rx }, { "business.name": rx }];
    }
    if (req.query.status && req.query.status !== "all") match.status = req.query.status === "active" ? { $ne: "inactive" } : "inactive";
    const items = await users()
      .aggregate([
        { $match: match },
        { $addFields: { idStr: { $toString: "$_id" } } },
        {
          $lookup: {
            from: "packages",
            localField: "idStr",
            foreignField: "managerId",
            pipeline: [{ $match: { deleted: { $ne: true } } }, { $project: { _id: 1 } }],
            as: "pk",
          },
        },
        {
          $lookup: {
            from: "bookings",
            localField: "idStr",
            foreignField: "managerId",
            pipeline: [{ $project: { status: 1, paymentStatus: 1, totalAmount: 1 } }],
            as: "bk",
          },
        },
        {
          $project: {
            name: 1, email: 1, image: 1, business: 1, phone: 1, createdAt: 1,
            status: { $ifNull: ["$status", "active"] },
            packageCount: { $size: "$pk" },
            bookingCount: { $size: "$bk" },
            revenue: {
              $sum: { $map: { input: { $filter: { input: "$bk", cond: { $eq: ["$$this.paymentStatus", "paid"] } } }, in: "$$this.totalAmount" } },
            },
          },
        },
        { $sort: { createdAt: -1 } },
      ])
      .toArray();
    res.json(items);
  })
);

router.get(
  "/managers/:id",
  ah(async (req, res) => {
    const _id = toId(req.params.id);
    const manager = _id && (await users().findOne({ _id, role: "manager" }));
    if (!manager) throw httpError(404, "Manager not found");
    const id = manager._id.toString();
    const [packages, bookings] = await Promise.all([
      col("packages").find({ managerId: id, deleted: { $ne: true } }, { projection: { menuItems: 0 } }).toArray(),
      col("bookings")
        .find({ managerId: id }, { projection: { "packageSnapshot.menuItems": 0, timeline: 0 } })
        .sort({ createdAt: -1 })
        .limit(50)
        .toArray(),
    ]);
    res.json({ ...publicUser(manager), packages, bookings });
  })
);

/* Authorize an existing registered user as a catering manager by email */
router.post(
  "/managers/authorize",
  validate(
    z.object({
      email: z.string().trim().toLowerCase().email(),
      businessName: z.string().trim().min(3).max(80),
      phone: z.string().trim().max(20).optional().default(""),
      address: z.string().trim().max(200).optional().default(""),
    })
  ),
  ah(async (req, res) => {
    const { email, businessName, phone, address } = req.valid;
    const user = await users().findOne({ email });
    if (!user) throw httpError(404, "No registered account uses this email. Ask the caterer to sign up first.");
    if (user.role === "admin") throw httpError(400, "This account is an admin");
    if (user.role === "manager") throw httpError(409, "This user is already a catering manager");
    await users().updateOne(
      { _id: user._id },
      {
        $set: {
          role: "manager",
          status: "active",
          business: { name: businessName, phone, address, description: user.business?.description || "", image: "" },
          updatedAt: new Date(),
        },
      }
    );
    await col("managerApplications").updateMany(
      { userId: user._id.toString(), status: "pending" },
      { $set: { status: "approved", reviewedAt: new Date() } }
    );
    await notify(user, {
      message: `You are now an authorized CaterPro catering partner. Log in again to open your manager dashboard.`,
      type: "success",
      link: "/dashboard/manager",
      emailSubject: "Welcome to CaterPro Partners",
    });
    res.json({ message: `${user.name} is now a catering manager` });
  })
);

/* Partner applications submitted by customers */
router.get(
  "/applications",
  ah(async (req, res) => {
    const status = req.query.status || "pending";
    const filter = status === "all" ? {} : { status };
    res.json(await col("managerApplications").find(filter).sort({ createdAt: -1 }).toArray());
  })
);

router.patch(
  "/applications/:id",
  validate(z.object({ action: z.enum(["approve", "reject"]), note: z.string().trim().max(300).optional() })),
  ah(async (req, res) => {
    const _id = toId(req.params.id);
    const app = _id && (await col("managerApplications").findOne({ _id }));
    if (!app) throw httpError(404, "Application not found");
    if (app.status !== "pending") throw httpError(400, "Application already reviewed");
    const approve = req.valid.action === "approve";
    await col("managerApplications").updateOne(
      { _id },
      { $set: { status: approve ? "approved" : "rejected", note: req.valid.note || "", reviewedAt: new Date() } }
    );
    const user = await users().findOne({ _id: toId(app.userId) });
    if (approve && user) {
      await users().updateOne(
        { _id: user._id },
        { $set: { role: "manager", status: "active", business: app.business, updatedAt: new Date() } }
      );
    }
    await notify(user, {
      message: approve
        ? "Your partner application was approved! Open your Manager Dashboard to publish packages."
        : `Your partner application was not approved.${req.valid.note ? " " + req.valid.note : ""}`,
      type: approve ? "success" : "error",
      link: approve ? "/dashboard/manager" : "/dashboard/customer",
      emailSubject: approve ? "Partner application approved" : "Partner application update",
    });
    res.json({ message: approve ? "Application approved" : "Application rejected" });
  })
);

/* Activate / deactivate any account (managers mainly) */
router.patch(
  "/users/:id/status",
  validate(z.object({ status: z.enum(["active", "inactive"]) })),
  ah(async (req, res) => {
    const _id = toId(req.params.id);
    if (!_id) throw httpError(400, "Invalid id");
    if (_id.equals(req.user._id)) throw httpError(400, "You cannot change your own status");
    const user = await users().findOneAndUpdate(
      { _id, role: { $ne: "admin" } },
      { $set: { status: req.valid.status, updatedAt: new Date() } },
      { returnDocument: "after" }
    );
    if (!user) throw httpError(404, "User not found");
    if (user.role === "manager") {
      // hide a deactivated manager's packages from the marketplace
      await col("packages").updateMany(
        { managerId: user._id.toString(), deleted: { $ne: true } },
        { $set: { managerActive: req.valid.status === "active" } }
      );
      if (req.valid.status === "inactive") {
        await col("packages").updateMany(
          { managerId: user._id.toString(), visibility: "public" },
          { $set: { visibility: "hidden", hiddenByAdmin: true } }
        );
      } else {
        await col("packages").updateMany(
          { managerId: user._id.toString(), hiddenByAdmin: true },
          { $set: { visibility: "public" }, $unset: { hiddenByAdmin: "" } }
        );
      }
    }
    res.json({ message: `Account ${req.valid.status === "active" ? "activated" : "deactivated"}` });
  })
);

/* Change role (customer -> manager/admin, etc.) */
router.patch(
  "/users/:id/role",
  validate(z.object({ role: z.enum(["customer", "manager", "admin"]) })),
  ah(async (req, res) => {
    const _id = toId(req.params.id);
    if (!_id) throw httpError(400, "Invalid id");
    if (_id.equals(req.user._id)) throw httpError(400, "You cannot change your own role");
    const user = await users().findOne({ _id });
    if (!user) throw httpError(404, "User not found");
    if (user.role === "manager" && req.valid.role !== "manager") {
      const active = await col("bookings").countDocuments({
        managerId: user._id.toString(),
        status: { $in: ["pending", "confirmed", "preparation", "in_progress"] },
      });
      if (active) throw httpError(409, `This manager has ${active} active booking(s)`);
    }
    const set = { role: req.valid.role, updatedAt: new Date() };
    if (req.valid.role === "manager" && !user.business) {
      set.business = { name: `${user.name}'s Catering`, description: "", phone: user.phone || "", address: user.address || "", image: "" };
    }
    await users().updateOne({ _id }, { $set: set });
    await notify(user, { message: `Your account role was changed to ${req.valid.role}.`, type: "info" });
    res.json({ message: `Role updated to ${req.valid.role}` });
  })
);

/* ---------------- Customers ---------------- */

router.get(
  "/customers",
  ah(async (req, res) => {
    const { page, limit, skip } = pageParams(req.query, 10);
    const match = { $or: [{ role: "customer" }, { role: { $exists: false } }] };
    if (req.query.search) {
      const rx = { $regex: escapeRegex(req.query.search), $options: "i" };
      match.$and = [{ $or: [{ name: rx }, { email: rx }] }];
    }
    const [items, total] = await Promise.all([
      users()
        .aggregate([
          { $match: match },
          { $sort: { createdAt: -1 } },
          { $skip: skip },
          { $limit: limit },
          { $addFields: { idStr: { $toString: "$_id" } } },
          {
            $lookup: {
              from: "bookings",
              localField: "idStr",
              foreignField: "customerId",
              pipeline: [{ $project: { totalAmount: 1, paymentStatus: 1 } }],
              as: "bk",
            },
          },
          {
            $project: {
              name: 1, email: 1, image: 1, phone: 1, createdAt: 1,
              role: { $ifNull: ["$role", "customer"] },
              status: { $ifNull: ["$status", "active"] },
              bookingCount: { $size: "$bk" },
              totalSpent: {
                $sum: { $map: { input: { $filter: { input: "$bk", cond: { $eq: ["$$this.paymentStatus", "paid"] } } }, in: "$$this.totalAmount" } },
              },
            },
          },
        ])
        .toArray(),
      users().countDocuments(match),
    ]);
    res.json({ items, total, page, totalPages: Math.ceil(total / limit) });
  })
);

router.get(
  "/users/:id",
  ah(async (req, res) => {
    const _id = toId(req.params.id);
    const user = _id && (await users().findOne({ _id }));
    if (!user) throw httpError(404, "User not found");
    const bookings = await col("bookings")
      .find({ customerId: user._id.toString() }, { projection: { "packageSnapshot.menuItems": 0, timeline: 0 } })
      .sort({ createdAt: -1 })
      .limit(30)
      .toArray();
    res.json({ ...publicUser(user), bookings });
  })
);

/* ---------------- Packages ---------------- */

router.get(
  "/packages",
  ah(async (req, res) => {
    const { search, category, visibility, managerId } = req.query;
    const { page, limit, skip } = pageParams(req.query, 10);
    const filter = { deleted: { $ne: true } };
    if (search) filter.name = { $regex: escapeRegex(search), $options: "i" };
    if (category && category !== "all") filter.category = category;
    if (visibility && visibility !== "all") filter.visibility = visibility;
    if (managerId && managerId !== "all") filter.managerId = managerId;
    const [items, total] = await Promise.all([
      col("packages").find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      col("packages").countDocuments(filter),
    ]);
    res.json({ items, total, page, totalPages: Math.ceil(total / limit) });
  })
);

router.patch(
  "/packages/:id/visibility",
  validate(z.object({ visibility: z.enum(["public", "hidden"]).optional(), featured: z.boolean().optional(), note: z.string().max(300).optional() })),
  ah(async (req, res) => {
    const _id = toId(req.params.id);
    const pkg = _id && (await col("packages").findOne({ _id }));
    if (!pkg) throw httpError(404, "Package not found");
    const set = { updatedAt: new Date() };
    if (req.valid.visibility) set.visibility = req.valid.visibility;
    if (typeof req.valid.featured === "boolean") set.featured = req.valid.featured;
    await col("packages").updateOne({ _id }, { $set: set });
    if (req.valid.visibility === "hidden") {
      await notify(
        { _id: pkg.managerId },
        { message: `Admin hid your package "${pkg.name}".${req.valid.note ? " Reason: " + req.valid.note : ""}`, type: "error" }
      );
    }
    res.json({ message: "Package updated" });
  })
);

/* ---------------- Bookings ---------------- */

router.get(
  "/bookings",
  ah(async (req, res) => {
    const { search, managerId, status, paymentStatus, from, to, issue } = req.query;
    const { page, limit, skip } = pageParams(req.query, 10);
    const filter = {};
    if (search) filter.customerName = { $regex: escapeRegex(search), $options: "i" };
    if (managerId && managerId !== "all") filter.managerId = managerId;
    if (status === "awaiting_payment") Object.assign(filter, { status: "completed", paymentStatus: "unpaid" });
    else if (status && status !== "all") filter.status = status;
    if (paymentStatus && paymentStatus !== "all") filter.paymentStatus = paymentStatus;
    if (issue === "open") filter["issue.status"] = "open";
    if (issue === "flagged") filter.flagged = true;
    if (from || to) {
      filter.eventDate = {};
      if (from) filter.eventDate.$gte = new Date(from);
      if (to) filter.eventDate.$lte = new Date(new Date(to).getTime() + 864e5 - 1);
    }
    const [items, total] = await Promise.all([
      col("bookings")
        .find(filter, { projection: { "packageSnapshot.menuItems": 0, timeline: 0 } })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      col("bookings").countDocuments(filter),
    ]);
    res.json({ items, total, page, totalPages: Math.ceil(total / limit) });
  })
);

/* Resolve reported issues / flag fraudulent activity / force-cancel */
router.patch(
  "/bookings/:id/moderate",
  validate(
    z.object({
      action: z.enum(["resolve_issue", "flag", "unflag", "cancel"]),
      note: z.string().trim().max(500).optional().default(""),
    })
  ),
  ah(async (req, res) => {
    const _id = toId(req.params.id);
    const booking = _id && (await col("bookings").findOne({ _id }));
    if (!booking) throw httpError(404, "Booking not found");
    const { action, note } = req.valid;
    const update = { $set: { updatedAt: new Date() } };
    if (action === "resolve_issue") {
      if (!booking.issue) throw httpError(400, "No issue reported");
      update.$set["issue.status"] = "resolved";
      update.$set["issue.resolution"] = note;
      update.$set["issue.resolvedAt"] = new Date();
    }
    if (action === "flag") Object.assign(update.$set, { flagged: true, flagNote: note });
    if (action === "unflag") Object.assign(update.$set, { flagged: false, flagNote: "" });
    if (action === "cancel") {
      if (booking.paymentStatus === "paid") throw httpError(400, "Paid bookings cannot be cancelled. Refund first.");
      if (["completed", "cancelled", "rejected"].includes(booking.status)) throw httpError(400, "This booking is already closed");
      update.$set.status = "cancelled";
      update.$set.cancelReason = note || "Cancelled by admin";
      update.$push = { timeline: { status: "cancelled", note: note || "Cancelled by admin", by: "admin", at: new Date() } };
    }
    await col("bookings").updateOne({ _id }, update);
    if (action === "cancel" || action === "resolve_issue") {
      const msg =
        action === "cancel"
          ? `Admin cancelled booking "${booking.packageSnapshot.name}". ${note}`
          : `Your reported issue on "${booking.packageSnapshot.name}" was resolved. ${note}`;
      await notify({ _id: booking.customerId }, { message: msg, type: "info" });
      await notify({ _id: booking.managerId }, { message: msg, type: "info" });
    }
    res.json({ message: "Booking updated" });
  })
);

export default router;
