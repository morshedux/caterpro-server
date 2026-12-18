import { Router } from "express";
import { z } from "zod";
import { col, users, toId } from "../db.js";
import { verifyToken, requireRole } from "../middleware/auth.js";
import { ah, validate, httpError, notify, pageParams, BOOKING_FLOW } from "../utils/helpers.js";

const router = Router();
router.use(verifyToken);

const MAX_ONLINE_AMOUNT = 999999; // single-payment limit of the payment gateway (BDT)

const bookingSchema = z.object({
  packageId: z.string().min(1),
  eventType: z.enum(["Wedding", "Corporate", "Birthday", "Outdoor", "Family Gathering", "Religious", "Other"]),
  eventDate: z.coerce.date(),
  eventTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "use HH:MM")
    .optional()
    .default("12:00"),
  location: z.string().trim().min(5, "please enter a full address").max(200),
  guestCount: z.coerce.number().int("must be a whole number").min(1).max(5000),
  contactPhone: z
    .string()
    .trim()
    .regex(/^(\+?88)?01[3-9]\d{8}$/, "enter a valid Bangladeshi phone number"),
  specialInstructions: z.string().trim().max(1000).optional().default(""),
  // any client supplied amount is ignored on purpose
});

/** Loads a booking and makes sure the current user may see it */
async function loadBooking(req) {
  const _id = toId(req.params.id);
  const booking = _id && (await col("bookings").findOne({ _id }));
  if (!booking) throw httpError(404, "Booking not found");
  const { role, id } = req.user;
  const allowed =
    role === "admin" ||
    (role === "customer" && booking.customerId === id) ||
    (role === "manager" && booking.managerId === id);
  if (!allowed) throw httpError(403, "You do not have access to this booking");
  return booking;
}

const pushTimeline = (status, note, by) => ({ status, note, by, at: new Date() });

/* Customer: create a booking request (amount computed on the server) */
router.post(
  "/",
  requireRole("customer"),
  validate(bookingSchema),
  ah(async (req, res) => {
    const data = req.valid;
    const pkgId = toId(data.packageId);
    const pkg = pkgId && (await col("packages").findOne({ _id: pkgId, visibility: "public", deleted: { $ne: true } }));
    if (!pkg) throw httpError(404, "This package is not available for booking");

    const tomorrow = new Date();
    tomorrow.setHours(0, 0, 0, 0);
    tomorrow.setDate(tomorrow.getDate() + 2);
    if (data.eventDate < tomorrow) throw httpError(400, "eventDate: event must be at least 2 days from today");
    const maxDate = new Date();
    maxDate.setFullYear(maxDate.getFullYear() + 2);
    if (data.eventDate > maxDate) throw httpError(400, "eventDate: bookings can be made up to 2 years ahead");
    if (data.guestCount < pkg.minGuests) {
      throw httpError(400, `guestCount: this package requires at least ${pkg.minGuests} guests`);
    }

    const totalAmount = pkg.pricePerPerson * data.guestCount;
    if (totalAmount > MAX_ONLINE_AMOUNT) {
      throw httpError(400, "guestCount: total exceeds the 9,99,999 BDT online payment limit, please reduce guests");
    }

    const manager = await users().findOne({ _id: toId(pkg.managerId) });
    if (!manager || manager.status === "inactive") throw httpError(400, "This caterer is not accepting bookings now");

    const now = new Date();
    const doc = {
      ...data,
      packageId: pkg._id.toString(),
      packageSnapshot: {
        name: pkg.name,
        image: pkg.image,
        category: pkg.category,
        pricePerPerson: pkg.pricePerPerson,
        minGuests: pkg.minGuests,
        menuItems: pkg.menuItems,
        description: pkg.description,
      },
      customerId: req.user.id,
      customerName: req.user.name,
      customerEmail: req.user.email,
      customerImage: req.user.image || "",
      managerId: pkg.managerId,
      managerName: manager.business?.name || manager.name,
      pricePerPerson: pkg.pricePerPerson,
      totalAmount,
      status: "pending",
      paymentStatus: "unpaid",
      timeline: [pushTimeline("pending", "Booking request submitted", "customer")],
      createdAt: now,
      updatedAt: now,
    };
    const { insertedId } = await col("bookings").insertOne(doc);

    await notify(manager, {
      message: `New booking request from ${req.user.name} for "${pkg.name}" (${data.guestCount} guests).`,
      type: "booking",
      link: `/dashboard/manager/bookings`,
      emailSubject: "New catering booking request",
    });
    await notify(req.user, {
      message: `Your booking request for "${pkg.name}" was submitted. Total: ${totalAmount.toLocaleString()} BDT.`,
      type: "booking",
      link: `/dashboard/customer/bookings/${insertedId}`,
      emailSubject: "Booking request received – CaterPro",
    });

    res.status(201).json({ ...doc, _id: insertedId });
  })
);

/* Customer: own bookings */
router.get(
  "/my",
  requireRole("customer"),
  ah(async (req, res) => {
    const { status } = req.query;
    const { page, limit, skip } = pageParams(req.query, 10);
    const filter = { customerId: req.user.id };
    if (status === "awaiting_payment") Object.assign(filter, { status: "completed", paymentStatus: "unpaid" });
    else if (status === "active") filter.status = { $in: BOOKING_FLOW.slice(0, 3) };
    else if (status && status !== "all") filter.status = status;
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

/* Booking details for customer owner, manager owner or admin */
router.get(
  "/:id",
  ah(async (req, res) => {
    const booking = await loadBooking(req);
    const [transactions, review, manager] = await Promise.all([
      col("transactions").find({ bookingId: booking._id.toString() }).sort({ createdAt: -1 }).toArray(),
      col("reviews").findOne({ bookingId: booking._id.toString() }),
      users().findOne(
        { _id: toId(booking.managerId) },
        { projection: { name: 1, email: 1, image: 1, business: 1, phone: 1 } }
      ),
    ]);
    res.json({ ...booking, transactions, review, manager });
  })
);

/* Customer: cancel while pending */
router.patch(
  "/:id/cancel",
  requireRole("customer"),
  ah(async (req, res) => {
    const booking = await loadBooking(req);
    if (booking.status !== "pending") throw httpError(400, "Only pending requests can be cancelled");
    const reason = String(req.body?.reason || "").slice(0, 300);
    await col("bookings").updateOne(
      { _id: booking._id, status: "pending" },
      {
        $set: { status: "cancelled", cancelReason: reason, updatedAt: new Date() },
        $push: { timeline: pushTimeline("cancelled", reason || "Cancelled by customer", "customer") },
      }
    );
    await notify(
      { _id: booking.managerId },
      { message: `${booking.customerName} cancelled the request for "${booking.packageSnapshot.name}".`, type: "booking" }
    );
    res.json({ message: "Booking cancelled" });
  })
);

/* Manager: accept or reject a pending request */
router.patch(
  "/:id/respond",
  requireRole("manager"),
  validate(z.object({ action: z.enum(["accept", "reject"]), note: z.string().trim().max(500).optional() })),
  ah(async (req, res) => {
    const booking = await loadBooking(req);
    if (booking.status !== "pending") throw httpError(400, "This request has already been handled");
    const { action, note } = req.valid;
    const status = action === "accept" ? "confirmed" : "rejected";
    await col("bookings").updateOne(
      { _id: booking._id, status: "pending" },
      {
        $set: { status, managerNote: note || "", updatedAt: new Date(), ...(status === "confirmed" && { confirmedAt: new Date() }) },
        $push: {
          timeline: pushTimeline(status, note || (status === "confirmed" ? "Booking accepted" : "Booking rejected"), "manager"),
        },
      }
    );
    const customer = await users().findOne({ _id: toId(booking.customerId) });
    await notify(customer, {
      message:
        status === "confirmed"
          ? `Great news! "${booking.packageSnapshot.name}" for ${new Date(booking.eventDate).toDateString()} is confirmed. No payment is needed until the event is completed.`
          : `Sorry, your request for "${booking.packageSnapshot.name}" was declined.${note ? " Reason: " + note : ""}`,
      type: status === "confirmed" ? "success" : "error",
      link: `/dashboard/customer/bookings/${booking._id}`,
      emailSubject: status === "confirmed" ? "Your catering booking is confirmed" : "Your booking request was declined",
    });
    res.json({ message: status === "confirmed" ? "Booking confirmed" : "Booking rejected", status });
  })
);

/* Manager: move an event forward Confirmed -> Preparation -> In Progress -> Completed */
router.patch(
  "/:id/progress",
  requireRole("manager"),
  validate(z.object({ status: z.enum(["preparation", "in_progress", "completed"]), note: z.string().trim().max(300).optional() })),
  ah(async (req, res) => {
    const booking = await loadBooking(req);
    const current = BOOKING_FLOW.indexOf(booking.status);
    const next = BOOKING_FLOW.indexOf(req.valid.status);
    if (current === -1) throw httpError(400, "Only confirmed bookings can be progressed");
    if (next !== current + 1) throw httpError(400, `Next allowed status is "${BOOKING_FLOW[current + 1] || "none"}"`);
    const set = { status: req.valid.status, updatedAt: new Date() };
    if (req.valid.status === "completed") set.completedAt = new Date();
    const r = await col("bookings").updateOne(
      { _id: booking._id, status: booking.status },
      { $set: set, $push: { timeline: pushTimeline(req.valid.status, req.valid.note || "", "manager") } }
    );
    if (!r.modifiedCount) throw httpError(409, "Booking changed meanwhile, please refresh");
    const customer = await users().findOne({ _id: toId(booking.customerId) });
    const labels = { preparation: "is being prepared", in_progress: "is now in progress", completed: "is completed" };
    await notify(customer, {
      message:
        `Your event "${booking.packageSnapshot.name}" ${labels[req.valid.status]}.` +
        (req.valid.status === "completed"
          ? ` You can now pay ${booking.totalAmount.toLocaleString()} BDT from your dashboard.`
          : ""),
      type: req.valid.status === "completed" ? "payment" : "info",
      link: `/dashboard/customer/bookings/${booking._id}`,
      emailSubject: req.valid.status === "completed" ? "Your event is complete – payment now available" : undefined,
    });
    res.json({ message: "Event status updated", status: req.valid.status });
  })
);

/* Customer: review a completed & paid booking */
router.post(
  "/:id/review",
  requireRole("customer"),
  validate(z.object({ rating: z.coerce.number().int().min(1).max(5), comment: z.string().trim().min(10).max(600) })),
  ah(async (req, res) => {
    const booking = await loadBooking(req);
    if (booking.status !== "completed" || booking.paymentStatus !== "paid") {
      throw httpError(400, "You can review after the event is completed and paid");
    }
    const bookingId = booking._id.toString();
    if (await col("reviews").findOne({ bookingId })) throw httpError(409, "You already reviewed this booking");
    await col("reviews").insertOne({
      bookingId,
      packageId: booking.packageId,
      packageName: booking.packageSnapshot.name,
      managerId: booking.managerId,
      customerId: req.user.id,
      name: req.user.name,
      image: req.user.image || "",
      eventType: booking.eventType,
      rating: req.valid.rating,
      comment: req.valid.comment,
      createdAt: new Date(),
    });
    // refresh the package rating with an aggregation
    const [agg] = await col("reviews")
      .aggregate([
        { $match: { packageId: booking.packageId } },
        { $group: { _id: null, avg: { $avg: "$rating" }, n: { $sum: 1 } } },
      ])
      .toArray();
    await col("packages").updateOne(
      { _id: toId(booking.packageId) },
      { $set: { rating: Math.round((agg?.avg || 0) * 10) / 10, reviewCount: agg?.n || 0 } }
    );
    res.status(201).json({ message: "Thanks for your review!" });
  })
);

/* Customer: report a problem with a booking (handled by admin) */
router.post(
  "/:id/report",
  requireRole("customer", "manager"),
  validate(z.object({ reason: z.string().trim().min(10, "please describe the issue").max(800) })),
  ah(async (req, res) => {
    const booking = await loadBooking(req);
    await col("bookings").updateOne(
      { _id: booking._id },
      {
        $set: {
          issue: { reason: req.valid.reason, by: req.user.role, reportedAt: new Date(), status: "open" },
          updatedAt: new Date(),
        },
      }
    );
    res.json({ message: "Issue reported. Our team will review it shortly." });
  })
);

export default router;
