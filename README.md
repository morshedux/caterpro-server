# CaterPro API (Server)

REST API for **CaterPro – Catering Service Management Platform**: a marketplace that connects customers with professional catering businesses. Customers browse fixed-price packages, request bookings, track event progress and pay online after the event. Caterers manage packages, menus, requests and events, and admins run the whole platform.

- **Live API:** https://caterpro-server-rouge.vercel.app
- **Live site:** https://caterpro-client-phi.vercel.app
- **Client repository:** https://github.com/morshedux/caterpro-client

## Key features

- **JWT verification compatible with BetterAuth.** Tokens issued by the Next.js app (BetterAuth JWT plugin) are verified with `jose` against the app's JWKS endpoint. The user's current role and status are loaded from MongoDB on every request.
- **Role-based access control.** `verifyToken` and `requireRole("admin" | "manager" | "customer")` middleware, plus per-resource ownership checks (customers see only their own bookings, managers only their own packages and bookings).
- **Server-side pricing.** The booking total is always `package.pricePerPerson × guestCount`, read from the database. Any amount sent by the client is ignored.
- **Booking workflow.** Pending → Confirmed → Preparation → In Progress → Completed, with every step recorded in a timeline. Customers can cancel while pending, and managers accept or reject.
- **Stripe "pay after service".** Checkout opens only for *completed* bookings. Each payment gets a unique transaction ID and is verified on the server (amount, currency and booking checked). Atomic updates prevent duplicate payments, and the webhook is supported. Admins can issue refunds. Managers can never mark a booking as paid.
- **Search, filtering, sorting and pagination in MongoDB.** Search by name, filter by category and price range, sort by price or rating.
- **Aggregation-pipeline analytics.** Monthly revenue, booking status distribution, popular packages, bookings per manager, completed bookings awaiting payment, and platform totals.
- **CaterPro Assistant (AI).** Gemini answers are grounded in the live package catalogue. It never invents packages or prices, and a deterministic catalogue fallback keeps it working if the AI service is unavailable.
- **Partner programme.** Customers apply to become caterers and admins approve them, or admins authorize an existing account directly. Admins can activate or deactivate managers (their packages are hidden automatically).
- Notifications (in-app and optional email via SMTP), wishlist, reviews with rating aggregation, newsletter, contact, and reporting and moderating booking issues.
- Validation of every request with **zod**.

## API overview

| Area | Endpoints |
| --- | --- |
| Packages | `GET /api/packages` (search, category, minPrice, maxPrice, sort, page), `GET /api/packages/featured`, `GET /api/packages/:id`, `POST/PATCH/DELETE /api/packages/:id` (manager/admin) |
| Categories | `GET /api/categories`, `POST/PATCH/DELETE` (admin) |
| Bookings | `POST /api/bookings`, `GET /api/bookings/my`, `GET /api/bookings/:id`, `PATCH /:id/cancel`, `PATCH /:id/respond`, `PATCH /:id/progress`, `POST /:id/review`, `POST /:id/report` |
| Payments | `POST /api/payments/checkout`, `GET /api/payments/verify`, `POST /api/payments/cancel`, `GET /api/payments/history`, `GET /api/payments/transaction/:id`, `POST /api/payments/:id/refund`, `POST /api/payments/webhook` |
| Manager | `GET /api/manager/packages`, `/bookings`, `/events`, `/calendar` |
| Admin | managers, applications, customers, users (role/status), packages, bookings (moderation) |
| Stats | `GET /api/stats/public`, `/admin`, `/manager`, `/customer` |
| Other | `POST /api/ai/chat`, `/api/wishlist`, `/api/notifications`, `/api/testimonials`, `/api/newsletter`, `/api/contact` |

## Run locally

```bash
npm install
cp .env.example .env   # fill in the values
npm run dev            # http://localhost:5000
```

Environment variables (see `.env.example`): `MONGODB_URI`, `DB_NAME`, `CLIENT_URL`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` (optional), `GEMINI_API_KEY`, `GEMINI_MODEL`, and optional `SMTP_*`. All secrets stay in environment variables and are never committed.

## npm packages used

| Package | Purpose |
| --- | --- |
| express | HTTP server and routing |
| mongodb | Official MongoDB driver (queries and aggregation pipelines) |
| jose | JWT verification against BetterAuth's JWKS |
| stripe | Checkout sessions, verification and refunds |
| @google/genai | Gemini API for the CaterPro Assistant |
| zod | Request validation |
| cors | Cross-origin access for the client |
| dotenv | Environment variable loading |
| nodemailer | Optional email notifications |
| nodemon (dev) | Auto-reload during development |
| mongodb-memory-server (dev) | Optional local database for development |
