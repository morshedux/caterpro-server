import { Router } from "express";
import { col } from "../db.js";
import { verifyToken, requireRole } from "../middleware/auth.js";
import { ah, pageParams, escapeRegex } from "../utils/helpers.js";

const router = Router();
router.use(verifyToken, requireRole("manager"));

/* All packages of the logged-in manager (incl. hidden) with booking counts */
router.get(
  "/packages",
  ah(async (req, res) => {
    const filter = { managerId: req.user.id, deleted: { $ne: true } };
    if (req.query.search) filter.name = { $regex: escapeRegex(req.query.search), $options: "i" };
    const items = await col("packages")
      .aggregate([
        { $match: filter },
        { $sort: { createdAt: -1 } },
        { $addFields: { idStr: { $toString: "$_id" } } },
        {
          $lookup: {
            from: "bookings",
            localField: "idStr",
            foreignField: "packageId",
            pipeline: [{ $project: { status: 1 } }],
            as: "b",
          },
        },
        {
          $addFields: {
            bookingCount: { $size: "$b" },
            activeBookings: {
              $size: {
                $filter: {
                  input: "$b",
                  cond: { $in: ["$$this.status", ["pending", "confirmed", "preparation", "in_progress"]] },
                },
              },
            },
          },
        },
        { $project: { b: 0, idStr: 0 } },
      ])
      .toArray();
    res.json(items);
  })
);

/* Booking requests: default = pending, can filter all statuses */
router.get(
  "/bookings",
  ah(async (req, res) => {
    const { status = "pending", search } = req.query;
    const { page, limit, skip } = pageParams(req.query, 10);
    const filter = { managerId: req.user.id };
    if (status !== "all") filter.status = status;
    if (search) {
      const rx = { $regex: escapeRegex(search), $options: "i" };
      filter.$or = [{ customerName: rx }, { "packageSnapshot.name": rx }, { location: rx }];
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

/* Confirmed events grouped as upcoming / ongoing / completed */
router.get(
  "/events",
  ah(async (req, res) => {
    const { view = "upcoming" } = req.query;
    const statusMap = {
      upcoming: ["confirmed"],
      ongoing: ["preparation", "in_progress"],
      completed: ["completed"],
      all: ["confirmed", "preparation", "in_progress", "completed"],
    };
    const filter = { managerId: req.user.id, status: { $in: statusMap[view] || statusMap.all } };
    const items = await col("bookings")
      .find(filter, { projection: { "packageSnapshot.menuItems": 0 } })
      .sort({ eventDate: view === "completed" ? -1 : 1 })
      .limit(100)
      .toArray();
    const counts = await col("bookings")
      .aggregate([
        { $match: { managerId: req.user.id, status: { $in: statusMap.all } } },
        { $group: { _id: "$status", n: { $sum: 1 } } },
      ])
      .toArray();
    res.json({ items, counts: Object.fromEntries(counts.map((c) => [c._id, c.n])) });
  })
);

/* Event calendar: confirmed events within a month */
router.get(
  "/calendar",
  ah(async (req, res) => {
    const year = parseInt(req.query.year) || new Date().getFullYear();
    const month = parseInt(req.query.month) || new Date().getMonth() + 1;
    const start = new Date(Date.UTC(year, month - 1, 1) - 7 * 864e5);
    const end = new Date(Date.UTC(year, month, 1) + 7 * 864e5);
    const items = await col("bookings")
      .find(
        {
          managerId: req.user.id,
          status: { $in: ["confirmed", "preparation", "in_progress", "completed"] },
          eventDate: { $gte: start, $lt: end },
        },
        {
          projection: {
            eventDate: 1, eventTime: 1, eventType: 1, status: 1, guestCount: 1, location: 1,
            customerName: 1, "packageSnapshot.name": 1, totalAmount: 1, paymentStatus: 1,
          },
        }
      )
      .sort({ eventDate: 1 })
      .toArray();
    res.json(items);
  })
);

export default router;
