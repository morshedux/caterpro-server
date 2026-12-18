import { Router } from "express";
import Stripe from "stripe";
import { col, users, toId } from "../db.js";
import { verifyToken, requireRole } from "../middleware/auth.js";
import { ah, httpError, notify, generateTransactionId, pageParams } from "../utils/helpers.js";

const router = Router();

let stripe;
const getStripe = () => {
  if (!process.env.STRIPE_SECRET_KEY) throw httpError(503, "Payments are not configured yet");
  if (!stripe) stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  return stripe;
};

const clientUrl = () => (process.env.CLIENT_URL || "http://localhost:3000").replace(/\/$/, "");

/**
 * Marks a checkout session as paid. Idempotent: called by both the redirect
 * verification and the webhook; the conditional updates guarantee a booking
 * can only ever be paid once.
 */
async function settleSession(session) {
  const tx = await col("transactions").findOne({ sessionId: session.id });
  if (!tx) throw httpError(404, "Transaction not found");
  if (tx.status === "paid") return { tx, already: true };

  const booking = await col("bookings").findOne({ _id: toId(tx.bookingId) });
  const expected = Math.round(booking.totalAmount * 100);
  const valid =
    session.payment_status === "paid" &&
    session.metadata?.bookingId === tx.bookingId &&
    session.amount_total === expected &&
    session.currency === "bdt";

  if (!valid) {
    if (session.status === "expired" || session.payment_status === "unpaid") {
      await col("transactions").updateOne(
        { _id: tx._id, status: "pending" },
        { $set: { status: "failed", updatedAt: new Date() } }
      );
    }
    return { tx: { ...tx, status: "failed" }, failed: true };
  }

  // claim the booking atomically – only one transaction can flip it to paid
  const claim = await col("bookings").updateOne(
    { _id: booking._id, paymentStatus: { $ne: "paid" }, status: "completed" },
    {
      $set: { paymentStatus: "paid", paidAt: new Date(), transactionId: tx.transactionId, updatedAt: new Date() },
      $push: { timeline: { status: "paid", note: `Payment received (${tx.transactionId})`, by: "system", at: new Date() } },
    }
  );
  if (!claim.modifiedCount) {
    // booking already paid by another session: refund this duplicate
    try {
      await getStripe().refunds.create({ payment_intent: session.payment_intent });
      await col("transactions").updateOne({ _id: tx._id }, { $set: { status: "refunded", note: "Duplicate payment auto-refunded" } });
    } catch {
      /* ignore */
    }
    return { tx, duplicate: true };
  }

  await col("transactions").updateOne(
    { _id: tx._id },
    {
      $set: {
        status: "paid",
        paymentIntent: session.payment_intent,
        method: session.payment_method_types?.[0] === "card" ? "Card (Stripe)" : "Stripe",
        payerEmail: session.customer_details?.email || tx.customerEmail,
        paidAt: new Date(),
        updatedAt: new Date(),
      },
    }
  );

  const customer = await users().findOne({ _id: toId(tx.customerId) });
  await notify(customer, {
    message: `Payment of ${tx.amount.toLocaleString()} BDT for "${booking.packageSnapshot.name}" was successful. Transaction ID: ${tx.transactionId}.`,
    type: "success",
    link: `/dashboard/customer/bookings/${booking._id}`,
    emailSubject: "Payment successful – CaterPro",
  });
  const manager = await users().findOne({ _id: toId(tx.managerId) });
  await notify(manager, {
    message: `${booking.customerName} paid ${tx.amount.toLocaleString()} BDT for "${booking.packageSnapshot.name}".`,
    type: "payment",
    link: `/dashboard/manager/payments`,
    emailSubject: "You received a payment – CaterPro",
  });
  return { tx: { ...tx, status: "paid" } };
}

/* Customer: start Stripe Checkout for a completed, unpaid booking */
router.post(
  "/checkout",
  verifyToken,
  requireRole("customer"),
  ah(async (req, res) => {
    const _id = toId(req.body?.bookingId);
    const booking = _id && (await col("bookings").findOne({ _id, customerId: req.user.id }));
    if (!booking) throw httpError(404, "Booking not found");
    if (booking.status !== "completed") throw httpError(400, "Payment is available only after the event is completed");
    if (booking.paymentStatus === "paid") throw httpError(409, "This booking has already been paid");

    const bookingId = booking._id.toString();
    const s = getStripe();

    // reuse an open session instead of creating duplicates
    const open = await col("transactions").findOne({ bookingId, status: "pending" }, { sort: { createdAt: -1 } });
    if (open?.sessionId) {
      const existing = await s.checkout.sessions.retrieve(open.sessionId);
      if (existing.status === "open" && existing.amount_total === Math.round(booking.totalAmount * 100)) {
        return res.json({ url: existing.url, transactionId: open.transactionId });
      }
      if (existing.payment_status === "paid") {
        await settleSession(existing);
        throw httpError(409, "This booking has already been paid");
      }
      await col("transactions").updateOne({ _id: open._id }, { $set: { status: "failed", updatedAt: new Date() } });
    }

    const transactionId = generateTransactionId();
    const session = await s.checkout.sessions.create(
      {
        mode: "payment",
        customer_email: req.user.email,
        client_reference_id: transactionId,
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: "bdt",
              // amount always comes from the database, never from the client
              unit_amount: Math.round(booking.totalAmount * 100),
              product_data: {
                name: booking.packageSnapshot.name,
                description: `${booking.guestCount} guests × ${booking.pricePerPerson} BDT · ${new Date(booking.eventDate).toDateString()}`,
                images: booking.packageSnapshot.image ? [booking.packageSnapshot.image] : [],
              },
            },
          },
        ],
        metadata: { bookingId, transactionId, customerId: req.user.id },
        payment_intent_data: { metadata: { bookingId, transactionId } },
        success_url: `${clientUrl()}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${clientUrl()}/payment/cancel?booking=${bookingId}&tx=${transactionId}`,
        expires_at: Math.floor(Date.now() / 1000) + 60 * 60,
      },
      { idempotencyKey: transactionId }
    );

    await col("transactions").insertOne({
      transactionId,
      sessionId: session.id,
      bookingId,
      packageName: booking.packageSnapshot.name,
      customerId: booking.customerId,
      customerName: booking.customerName,
      customerEmail: booking.customerEmail,
      managerId: booking.managerId,
      managerName: booking.managerName,
      amount: booking.totalAmount,
      currency: "BDT",
      method: "Stripe Checkout",
      status: "pending",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    res.json({ url: session.url, transactionId });
  })
);

/* Customer: verify a session after redirect (server side check with Stripe) */
router.get(
  "/verify",
  verifyToken,
  requireRole("customer"),
  ah(async (req, res) => {
    const sessionId = String(req.query.session_id || "");
    if (!sessionId.startsWith("cs_")) throw httpError(400, "Invalid session");
    const tx = await col("transactions").findOne({ sessionId, customerId: req.user.id });
    if (!tx) throw httpError(404, "Transaction not found");
    const session = await getStripe().checkout.sessions.retrieve(sessionId);
    const result = await settleSession(session);
    res.json({
      status: result.failed ? "failed" : result.duplicate ? "duplicate" : "paid",
      transactionId: tx.transactionId,
      amount: tx.amount,
      bookingId: tx.bookingId,
      packageName: tx.packageName,
    });
  })
);

/* Customer: cancelled checkout -> mark the pending transaction failed */
router.post(
  "/cancel",
  verifyToken,
  requireRole("customer"),
  ah(async (req, res) => {
    const transactionId = String(req.body?.transactionId || "");
    const tx = await col("transactions").findOne({ transactionId, customerId: req.user.id });
    if (!tx) return res.json({ message: "ok" });
    if (tx.status === "pending") {
      const session = await getStripe().checkout.sessions.retrieve(tx.sessionId);
      if (session.payment_status === "paid") {
        await settleSession(session);
      } else {
        if (session.status === "open") await getStripe().checkout.sessions.expire(tx.sessionId).catch(() => {});
        await col("transactions").updateOne(
          { _id: tx._id, status: "pending" },
          { $set: { status: "failed", note: "Checkout cancelled by customer", updatedAt: new Date() } }
        );
      }
    }
    res.json({ message: "Payment cancelled" });
  })
);

/* Payment history: customer sees own, manager sees own business, admin sees everything */
router.get(
  "/history",
  verifyToken,
  ah(async (req, res) => {
    const { status, search } = req.query;
    const { page, limit, skip } = pageParams(req.query, 10);
    const filter = {};
    if (req.user.role === "customer") filter.customerId = req.user.id;
    if (req.user.role === "manager") filter.managerId = req.user.id;
    if (status && status !== "all") filter.status = status;
    if (search) {
      const rx = { $regex: String(search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
      filter.$or = [{ transactionId: rx }, { customerName: rx }, { packageName: rx }, { managerName: rx }];
    }
    const [items, total] = await Promise.all([
      col("transactions").find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      col("transactions").countDocuments(filter),
    ]);
    res.json({ items, total, page, totalPages: Math.ceil(total / limit) });
  })
);

router.get(
  "/transaction/:transactionId",
  verifyToken,
  ah(async (req, res) => {
    const tx = await col("transactions").findOne({ transactionId: req.params.transactionId });
    if (!tx) throw httpError(404, "Transaction not found");
    const { role, id } = req.user;
    if (role !== "admin" && tx.customerId !== id && tx.managerId !== id) throw httpError(403, "Access denied");
    const booking = await col("bookings").findOne(
      { _id: toId(tx.bookingId) },
      { projection: { "packageSnapshot.menuItems": 0, timeline: 0 } }
    );
    res.json({ ...tx, booking });
  })
);

/* Admin: refund a paid transaction */
router.post(
  "/:transactionId/refund",
  verifyToken,
  requireRole("admin"),
  ah(async (req, res) => {
    const tx = await col("transactions").findOne({ transactionId: req.params.transactionId });
    if (!tx) throw httpError(404, "Transaction not found");
    if (tx.status !== "paid") throw httpError(400, "Only paid transactions can be refunded");
    await getStripe().refunds.create({ payment_intent: tx.paymentIntent });
    await col("transactions").updateOne(
      { _id: tx._id },
      { $set: { status: "refunded", refundedAt: new Date(), note: String(req.body?.reason || "Refunded by admin") } }
    );
    await col("bookings").updateOne(
      { _id: toId(tx.bookingId) },
      {
        $set: { paymentStatus: "refunded", updatedAt: new Date() },
        $push: { timeline: { status: "refunded", note: "Payment refunded by admin", by: "admin", at: new Date() } },
      }
    );
    await notify(
      { _id: tx.customerId },
      { message: `Your payment ${tx.transactionId} (${tx.amount.toLocaleString()} BDT) has been refunded.`, type: "payment" }
    );
    res.json({ message: "Refund issued" });
  })
);

/* Stripe webhook (optional, recommended in production) */
export async function stripeWebhook(req, res) {
  if (!process.env.STRIPE_WEBHOOK_SECRET) return res.status(200).send("webhook disabled");
  let event;
  try {
    event = getStripe().webhooks.constructEvent(
      req.body,
      req.headers["stripe-signature"],
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }
  try {
    const { connectDB } = await import("../db.js");
    await connectDB();
    if (["checkout.session.completed", "checkout.session.expired"].includes(event.type)) {
      await settleSession(event.data.object).catch(() => {});
    }
    res.json({ received: true });
  } catch {
    res.status(500).send("error");
  }
}

export default router;
