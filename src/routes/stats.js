import { Router } from "express";
import { col, users } from "../db.js";
import { verifyToken, requireRole } from "../middleware/auth.js";
import { ah } from "../utils/helpers.js";

const router = Router();

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Last 6 months of revenue from paid transactions (gaps filled with 0) */
async function monthlyRevenue(match) {
  const since = new Date();
  since.setMonth(since.getMonth() - 5, 1);
  since.setHours(0, 0, 0, 0);
  const rows = await col("transactions")
    .aggregate([
      { $match: { ...match, status: "paid", paidAt: { $gte: since } } },
      {
        $group: {
          _id: { y: { $year: "$paidAt" }, m: { $month: "$paidAt" } },
          revenue: { $sum: "$amount" },
          transactions: { $sum: 1 },
        },
      },
    ])
    .toArray();
  const out = [];
  for (let i = 0; i < 6; i++) {
    const d = new Date(since);
    d.setMonth(since.getMonth() + i);
    const row = rows.find((r) => r._id.y === d.getFullYear() && r._id.m === d.getMonth() + 1);
    out.push({ month: `${MONTHS[d.getMonth()]} ${String(d.getFullYear()).slice(2)}`, revenue: row?.revenue || 0, transactions: row?.transactions || 0 });
  }
  return out;
}

const statusDistribution = (match) =>
  col("bookings")
    .aggregate([{ $match: match }, { $group: { _id: "$status", value: { $sum: 1 } } }, { $project: { _id: 0, status: "$_id", value: 1 } }])
    .toArray();

const popularPackages = (match, limit = 5) =>
  col("bookings")
    .aggregate([
      { $match: { ...match, status: { $nin: ["rejected", "cancelled"] } } },
      {
        $group: {
          _id: "$packageId",
          name: { $first: "$packageSnapshot.name" },
          image: { $first: "$packageSnapshot.image" },
          bookings: { $sum: 1 },
          guests: { $sum: "$guestCount" },
          revenue: { $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, "$totalAmount", 0] } },
        },
      },
      { $sort: { bookings: -1, revenue: -1 } },
      { $limit: limit },
    ])
    .toArray();

const awaitingPayment = (match) =>
  col("bookings")
    .find(
      { ...match, status: "completed", paymentStatus: "unpaid" },
      { projection: { customerName: 1, managerName: 1, "packageSnapshot.name": 1, totalAmount: 1, eventDate: 1, completedAt: 1 } }
    )
    .sort({ completedAt: -1 })
    .limit(10)
    .toArray();

/* ---------- Public numbers for the landing page ---------- */
router.get(
  "/public",
  ah(async (req, res) => {
    const [[b], managers, packages] = await Promise.all([
      col("bookings")
        .aggregate([
          { $match: { status: "completed" } },
          { $group: { _id: null, events: { $sum: 1 }, guests: { $sum: "$guestCount" } } },
        ])
        .toArray(),
      users().countDocuments({ role: "manager", status: { $ne: "inactive" } }),
      col("packages").countDocuments({ visibility: "public", deleted: { $ne: true } }),
    ]);
    res.json({ events: b?.events || 0, guests: b?.guests || 0, managers, packages });
  })
);

router.use(verifyToken);

/* ---------- Admin: platform-wide statistics ---------- */
router.get(
  "/admin",
  requireRole("admin"),
  ah(async (req, res) => {
    const [userCounts, packageCount, [bookingFacet], [revenue], monthly, distribution, popular, perManager, awaiting, recent] =
      await Promise.all([
        users().aggregate([{ $group: { _id: { $ifNull: ["$role", "customer"] }, n: { $sum: 1 } } }]).toArray(),
        col("packages").countDocuments({ deleted: { $ne: true } }),
        col("bookings")
          .aggregate([
            {
              $facet: {
                total: [{ $count: "n" }],
                completed: [{ $match: { status: "completed" } }, { $count: "n" }],
                awaiting: [
                  { $match: { status: "completed", paymentStatus: "unpaid" } },
                  { $group: { _id: null, n: { $sum: 1 }, amount: { $sum: "$totalAmount" } } },
                ],
                issues: [{ $match: { "issue.status": "open" } }, { $count: "n" }],
              },
            },
          ])
          .toArray(),
        col("transactions")
          .aggregate([
            {
              $group: {
                _id: null,
                received: { $sum: { $cond: [{ $eq: ["$status", "paid"] }, "$amount", 0] } },
                successful: { $sum: { $cond: [{ $eq: ["$status", "paid"] }, 1, 0] } },
                refunded: { $sum: { $cond: [{ $eq: ["$status", "refunded"] }, "$amount", 0] } },
                failed: { $sum: { $cond: [{ $eq: ["$status", "failed"] }, 1, 0] } },
              },
            },
          ])
          .toArray(),
        monthlyRevenue({}),
        statusDistribution({}),
        popularPackages({}),
        col("bookings")
          .aggregate([
            {
              $group: {
                _id: "$managerId",
                name: { $first: "$managerName" },
                bookings: { $sum: 1 },
                completed: { $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] } },
                revenue: { $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, "$totalAmount", 0] } },
              },
            },
            { $sort: { bookings: -1 } },
            { $limit: 8 },
          ])
          .toArray(),
        awaitingPayment({}),
        col("bookings")
          .find({}, { projection: { customerName: 1, "packageSnapshot.name": 1, status: 1, paymentStatus: 1, totalAmount: 1, eventDate: 1, createdAt: 1 } })
          .sort({ createdAt: -1 })
          .limit(6)
          .toArray(),
      ]);
    const role = Object.fromEntries(userCounts.map((u) => [u._id, u.n]));
    res.json({
      cards: {
        customers: role.customer || 0,
        managers: role.manager || 0,
        packages: packageCount,
        bookings: bookingFacet.total[0]?.n || 0,
        completedEvents: bookingFacet.completed[0]?.n || 0,
        revenue: revenue?.received || 0,
        successfulTransactions: revenue?.successful || 0,
        refunded: revenue?.refunded || 0,
        failedTransactions: revenue?.failed || 0,
        awaitingPayment: bookingFacet.awaiting[0]?.n || 0,
        awaitingAmount: bookingFacet.awaiting[0]?.amount || 0,
        openIssues: bookingFacet.issues[0]?.n || 0,
      },
      monthly,
      distribution,
      popular,
      perManager,
      awaiting,
      recent,
    });
  })
);

/* ---------- Manager: own business statistics ---------- */
router.get(
  "/manager",
  requireRole("manager"),
  ah(async (req, res) => {
    const m = { managerId: req.user.id };
    const [packages, [facet], [tx], monthly, distribution, popular, awaiting, upcoming] = await Promise.all([
      col("packages").countDocuments({ ...m, deleted: { $ne: true } }),
      col("bookings")
        .aggregate([
          { $match: m },
          {
            $group: {
              _id: null,
              total: { $sum: 1 },
              pending: { $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] } },
              confirmed: { $sum: { $cond: [{ $in: ["$status", ["confirmed", "preparation", "in_progress"]] }, 1, 0] } },
              completed: { $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] } },
              awaiting: { $sum: { $cond: [{ $and: [{ $eq: ["$status", "completed"] }, { $eq: ["$paymentStatus", "unpaid"] }] }, 1, 0] } },
              pendingAmount: {
                $sum: { $cond: [{ $and: [{ $eq: ["$status", "completed"] }, { $eq: ["$paymentStatus", "unpaid"] }] }, "$totalAmount", 0] },
              },
            },
          },
        ])
        .toArray(),
      col("transactions")
        .aggregate([
          { $match: m },
          {
            $group: {
              _id: null,
              revenue: { $sum: { $cond: [{ $eq: ["$status", "paid"] }, "$amount", 0] } },
              successful: { $sum: { $cond: [{ $eq: ["$status", "paid"] }, 1, 0] } },
            },
          },
        ])
        .toArray(),
      monthlyRevenue(m),
      statusDistribution(m),
      popularPackages(m),
      awaitingPayment(m),
      col("bookings")
        .find(
          { ...m, status: { $in: ["confirmed", "preparation", "in_progress"] } },
          { projection: { customerName: 1, "packageSnapshot.name": 1, eventDate: 1, guestCount: 1, status: 1, location: 1 } }
        )
        .sort({ eventDate: 1 })
        .limit(5)
        .toArray(),
    ]);
    res.json({
      cards: {
        packages,
        totalRequests: facet?.total || 0,
        pending: facet?.pending || 0,
        confirmed: facet?.confirmed || 0,
        completed: facet?.completed || 0,
        revenue: tx?.revenue || 0,
        successfulTransactions: tx?.successful || 0,
        awaitingPayment: facet?.awaiting || 0,
        pendingAmount: facet?.pendingAmount || 0,
      },
      monthly,
      distribution,
      popular,
      awaiting,
      upcoming,
    });
  })
);

/* ---------- Customer overview ---------- */
router.get(
  "/customer",
  requireRole("customer"),
  ah(async (req, res) => {
    const m = { customerId: req.user.id };
    const [[facet], [paid], recent, distribution] = await Promise.all([
      col("bookings")
        .aggregate([
          { $match: m },
          {
            $group: {
              _id: null,
              total: { $sum: 1 },
              pending: { $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] } },
              confirmed: { $sum: { $cond: [{ $in: ["$status", ["confirmed", "preparation", "in_progress"]] }, 1, 0] } },
              completed: { $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] } },
              awaiting: { $sum: { $cond: [{ $and: [{ $eq: ["$status", "completed"] }, { $eq: ["$paymentStatus", "unpaid"] }] }, 1, 0] } },
            },
          },
        ])
        .toArray(),
      col("transactions")
        .aggregate([{ $match: { ...m, status: "paid" } }, { $group: { _id: null, amount: { $sum: "$amount" }, n: { $sum: 1 } } }])
        .toArray(),
      col("bookings")
        .find(m, { projection: { "packageSnapshot.name": 1, "packageSnapshot.image": 1, eventDate: 1, guestCount: 1, totalAmount: 1, status: 1, paymentStatus: 1 } })
        .sort({ createdAt: -1 })
        .limit(5)
        .toArray(),
      statusDistribution(m),
    ]);
    res.json({
      cards: {
        total: facet?.total || 0,
        pending: facet?.pending || 0,
        confirmed: facet?.confirmed || 0,
        completed: facet?.completed || 0,
        awaitingPayment: facet?.awaiting || 0,
        totalPaid: paid?.amount || 0,
        payments: paid?.n || 0,
      },
      recent,
      distribution,
    });
  })
);

export default router;
