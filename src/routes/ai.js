import { Router } from "express";
import { z } from "zod";
import { GoogleGenAI } from "@google/genai";
import { col } from "../db.js";
import { ah, validate } from "../utils/helpers.js";

const router = Router();

let ai;
const getAI = () => {
  if (!process.env.GEMINI_API_KEY) return null;
  if (!ai) ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  return ai;
};

// very small in-memory rate limiter per IP (protects the AI quota)
const hits = new Map();
const rateLimit = (req, res, next) => {
  const key = req.ip;
  const now = Date.now();
  const list = (hits.get(key) || []).filter((t) => now - t < 60_000);
  if (list.length >= 15) return res.status(429).json({ message: "Too many messages. Please wait a minute." });
  list.push(now);
  hits.set(key, list);
  next();
};

const chatSchema = z.object({
  message: z.string().trim().min(1, "message is empty").max(1000),
  history: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(4000) }))
    .max(20)
    .optional()
    .default([]),
});

/** Extracts guest count / budget / event type hints from free text */
function parseNeeds(text) {
  const t = text.toLowerCase().replace(/,/g, "");
  const guests = t.match(/(\d{2,5})\s*(guests?|people|persons?|pax|attendees|jon|জন)/);
  const budgetK = t.match(/(\d+(?:\.\d+)?)\s*k\b/);
  const budget = t.match(/(?:budget|bdt|tk|taka|৳)\D{0,12}(\d{3,8})|(\d{3,8})\s*(?:bdt|tk|taka|৳)/);
  const types = ["wedding", "corporate", "birthday", "outdoor", "family"];
  return {
    guests: guests ? Number(guests[1]) : null,
    budget: budgetK ? Number(budgetK[1]) * 1000 : budget ? Number(budget[1] || budget[2]) : null,
    type: types.find((x) => t.includes(x)) || null,
  };
}

/** Packages that actually fit the stated needs, ranked */
function rankPackages(packages, needs) {
  return packages
    .map((p) => {
      let score = p.rating || 0;
      const guests = Math.max(needs.guests || p.minGuests, p.minGuests);
      const total = p.pricePerPerson * guests;
      if (needs.type && p.category.includes(needs.type)) score += 5;
      if (needs.guests && needs.guests < p.minGuests) score -= 10;
      if (needs.budget) score += total <= needs.budget ? 6 - (needs.budget - total) / needs.budget : -8;
      return { ...p, estimatedTotal: total, score };
    })
    .sort((a, b) => b.score - a.score);
}

const FAQ = `Booking & payment rules of CaterPro:
- Customers pick a package, submit event date (at least 2 days ahead), location, guest count (>= package minimum) and special instructions.
- Total = package price per person × guest count. It is calculated by the server; there is no negotiation, quotation bargaining, advance or partial payment.
- The catering manager accepts or rejects. Accepted bookings become Confirmed without any payment.
- Event progress: Confirmed → Preparation → In Progress → Completed.
- After the manager marks the event Completed, the customer pays the full amount once by card through Stripe. Payment is verified on the server and the booking becomes Paid.
- Pending requests can be cancelled by the customer from the dashboard. Paid customers can leave a review.
- Businesses can apply to become partners via "Become a Catering Partner"; an admin approves them.`;

router.post(
  "/chat",
  rateLimit,
  validate(chatSchema),
  ah(async (req, res) => {
    const { message, history } = req.valid;
    const packages = await col("packages")
      .find(
        { visibility: "public", deleted: { $ne: true } },
        { projection: { name: 1, category: 1, pricePerPerson: 1, minGuests: 1, rating: 1, description: 1, managerName: 1, image: 1, "menuItems.name": 1, "menuItems.foodCategory": 1 } }
      )
      .limit(80)
      .toArray();

    const needs = parseNeeds([...history.filter((h) => h.role === "user").map((h) => h.content), message].join(" "));
    const ranked = rankPackages(
      packages.map((p) => ({ ...p, _id: p._id.toString() })),
      needs
    );
    const suggestions = (needs.guests || needs.budget || needs.type ? ranked.filter((p) => p.score > 0) : ranked)
      .slice(0, 3)
      .map(({ _id, name, category, pricePerPerson, minGuests, image, estimatedTotal }) => ({
        _id, name, category, pricePerPerson, minGuests, image, estimatedTotal,
      }));

    const catalog = packages
      .map(
        (p) =>
          `- [${p._id}] ${p.name} | category: ${p.category} | ${p.pricePerPerson} BDT/person | min ${p.minGuests} guests | rating ${p.rating || "new"} | by ${p.managerName} | menu: ${p.menuItems
            .map((m) => `${m.name} (${m.foodCategory})`)
            .join(", ")}`
      )
      .join("\n");

    const system = `You are "CaterPro Assistant", a friendly catering advisor for CaterPro, a Bangladeshi catering marketplace (currency BDT).
Help customers pick packages, explain contents and pricing, suggest menu combinations and answer booking/payment questions.
STRICT RULES:
- Recommend ONLY packages from the catalog below. Never invent packages, prices, discounts or availability.
- When you compute a cost, use price per person × guests and respect the minimum guest count.
- If nothing fits the budget, say so honestly and suggest the closest option or adjusting the guest count.
- Keep answers concise (under 180 words), use short bullet points and bold package names.
- Do not output package IDs. Mention that the customer can open the suggestion cards below your message.
${FAQ}

CATALOG (${packages.length} packages):
${catalog || "No packages are published yet."}`;

    const client = getAI();
    if (client) {
      const contents = [
        ...history.map((h) => ({ role: h.role === "assistant" ? "model" : "user", parts: [{ text: h.content }] })),
        { role: "user", parts: [{ text: message }] },
      ];
      // fall through a chain of models on transient 429/503 "high demand" errors
      const models = [process.env.GEMINI_MODEL || "gemini-3.8-flash", "gemini-3.5-flash-lite"].filter(
        (m, i, a) => a.indexOf(m) === i
      );
      for (const model of models) {
        try {
          const result = await client.models.generateContent({
            model,
            contents,
            config: { systemInstruction: system, temperature: 0.4, maxOutputTokens: 4096, httpOptions: { timeout: 20000 } },
          });
          const reply = result.text?.trim();
          if (reply) return res.json({ reply, suggestions, source: "gemini" });
          break;
        } catch (err) {
          console.error("Gemini error:", err.message);
          if (!/503|429|404|UNAVAILABLE|RESOURCE_EXHAUSTED|NOT_FOUND/.test(err.message)) break;
        }
      }
    }

    // Fallback: deterministic, data-grounded answer (no invented data)
    res.json({ reply: fallbackReply(message, needs, ranked), suggestions, source: "catalog" });
  })
);

function fallbackReply(message, needs, ranked) {
  const t = message.toLowerCase();
  if (/(pay|payment|stripe|card|refund)/.test(t)) {
    return "Payments on CaterPro are simple and safe:\n- No advance or partial payment is needed.\n- After the caterer marks your event **Completed**, a **Pay Now** button appears in your booking.\n- You pay the full amount once through Stripe, and it is verified on our server before your booking is marked **Paid**.";
  }
  if (/(cancel)/.test(t)) return "You can cancel a booking request from **Dashboard → My Bookings** while it is still **Pending**. Once a caterer confirms it, please contact them or our support team.";
  if (/(how|book|process|work)/.test(t) && !needs.guests && !needs.budget) {
    return "Booking takes 4 steps:\n1. **Explore** packages and open one to see the full menu.\n2. **Book This Package** with your event date, location and guest count. The total is calculated automatically.\n3. The caterer **confirms** your request, with no payment yet.\n4. **Enjoy your event**, then pay the full amount online once it is completed.";
  }
  if (!ranked.length) return "There are no published packages yet. Please check back soon!";
  const top = ranked.slice(0, 3);
  const intro =
    needs.guests || needs.budget
      ? `For ${needs.guests ? needs.guests + " guests" : "your event"}${needs.budget ? " with a budget of " + needs.budget.toLocaleString() + " BDT" : ""}, these packages fit best:`
      : "Here are some of our most popular packages:";
  const lines = top.map(
    (p) =>
      `- **${p.name}**: ${p.pricePerPerson} BDT/person (min ${p.minGuests} guests)${needs.guests ? `, about **${p.estimatedTotal.toLocaleString()} BDT** total` : ""}${needs.budget && p.estimatedTotal > needs.budget ? " (over budget)" : ""}`
  );
  return `${intro}\n${lines.join("\n")}\n\nOpen a suggestion card below to see the full menu.`;
}

export default router;
