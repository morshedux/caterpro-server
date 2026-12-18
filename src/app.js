import express from "express";
import cors from "cors";
import { connectDB } from "./db.js";
import categoryRoutes from "./routes/categories.js";
import packageRoutes from "./routes/packages.js";
import bookingRoutes from "./routes/bookings.js";
import paymentRoutes, { stripeWebhook } from "./routes/payments.js";
import userRoutes from "./routes/users.js";
import adminRoutes from "./routes/admin.js";
import managerRoutes from "./routes/manager.js";
import statsRoutes from "./routes/stats.js";
import aiRoutes from "./routes/ai.js";
import miscRoutes from "./routes/misc.js";

const app = express();

const allowed = [
  process.env.CLIENT_URL,
  ...(process.env.ALLOWED_ORIGINS || "").split(","),
  "http://localhost:3000",
]
  .filter(Boolean)
  .map((o) => o.trim().replace(/\/$/, ""));

app.use(
  cors({
    origin: (origin, cb) => cb(null, !origin || allowed.includes(origin) || /\.vercel\.app$/.test(origin)),
    credentials: true,
  })
);

// Stripe webhook needs the raw body, so it is registered before express.json()
app.post("/api/payments/webhook", express.raw({ type: "application/json" }), stripeWebhook);
app.use(express.json({ limit: "1mb" }));

// Lazily connect (works for long running servers and serverless functions alike)
app.use(async (req, res, next) => {
  try {
    await connectDB();
    next();
  } catch (err) {
    console.error("DB connection failed:", err.message);
    res.status(503).json({ message: "Database unavailable, please try again shortly" });
  }
});

app.get("/", (req, res) => res.json({ name: "CaterPro API", status: "ok" }));
app.get("/api/health", (req, res) => res.json({ status: "ok", time: new Date() }));

app.use("/api/categories", categoryRoutes);
app.use("/api/packages", packageRoutes);
app.use("/api/bookings", bookingRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/users", userRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/manager", managerRoutes);
app.use("/api/stats", statsRoutes);
app.use("/api/ai", aiRoutes);
app.use("/api", miscRoutes);

app.use((req, res) => res.status(404).json({ message: `Route ${req.method} ${req.originalUrl} not found` }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ message: status >= 500 ? "Something went wrong on our side" : err.message });
});

export default app;
