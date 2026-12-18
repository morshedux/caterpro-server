import crypto from "node:crypto";
import { col, toId } from "../db.js";
import { sendMail } from "./mailer.js";

/** Wraps async route handlers so thrown errors reach the error middleware */
export const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** Validates req[part] against a zod schema; replaces it with parsed data */
export const validate =
  (schema, part = "body") =>
  (req, res, next) => {
    const result = schema.safeParse(req[part]);
    if (!result.success) {
      const issue = result.error.issues[0];
      return res.status(400).json({
        message: `${issue.path.join(".") || "input"}: ${issue.message}`,
        errors: result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      });
    }
    req.valid = result.data;
    next();
  };

export const httpError = (status, message) => Object.assign(new Error(message), { status });

export const generateTransactionId = () =>
  `CP-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;

export const slugify = (s) =>
  s.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");

export const escapeRegex = (s = "") => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const pageParams = (q, def = 9, max = 50) => {
  const page = Math.max(1, parseInt(q.page) || 1);
  const limit = Math.min(max, Math.max(1, parseInt(q.limit) || def));
  return { page, limit, skip: (page - 1) * limit };
};

/** Stores an in-app notification and (optionally) e-mails the user */
export async function notify(user, { message, type = "info", link = "", emailSubject }) {
  if (!user?._id && !user?.id) return;
  const userId = (user._id || user.id).toString();
  await col("notifications").insertOne({
    userId,
    message,
    type,
    link,
    read: false,
    createdAt: new Date(),
  });
  let email = user.email;
  if (emailSubject && !email) {
    const u = await col("user").findOne({ _id: toId(userId) }, { projection: { email: 1 } });
    email = u?.email;
  }
  // awaited (with a cap) so serverless functions don't exit before the mail is sent
  if (emailSubject && email) {
    await Promise.race([sendMail(email, emailSubject, message).catch((e) => console.error("Mail error:", e.message)), new Promise((r) => setTimeout(r, 8000))]);
  }
}

export const BOOKING_FLOW = ["confirmed", "preparation", "in_progress", "completed"];
