import { createRemoteJWKSet, jwtVerify } from "jose";
import { users, toId } from "../db.js";

let jwks;
const getJWKS = () => {
  if (!jwks) {
    const base = (process.env.CLIENT_URL || "http://localhost:3000").replace(/\/$/, "");
    jwks = createRemoteJWKSet(new URL(`${base}/api/auth/jwks`));
  }
  return jwks;
};

/**
 * Verifies the BetterAuth issued JWT (EdDSA, signed by the client's JWKS)
 * and loads the *current* user record so role / status changes apply instantly.
 */
export async function verifyToken(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ message: "Authentication required" });

  try {
    const base = (process.env.CLIENT_URL || "http://localhost:3000").replace(/\/$/, "");
    const { payload } = await jwtVerify(token, getJWKS(), { issuer: base, audience: base });
    const _id = toId(payload.sub);
    const user = _id ? await users().findOne({ _id }) : null;
    if (!user) return res.status(401).json({ message: "User not found" });
    if (user.status === "inactive") {
      return res.status(403).json({ message: "Your account has been deactivated. Contact support." });
    }
    req.user = {
      id: user._id.toString(),
      _id: user._id,
      name: user.name,
      email: user.email,
      image: user.image,
      role: user.role || "customer",
    };
    next();
  } catch (err) {
    return res.status(401).json({ message: "Invalid or expired token" });
  }
}

/** Optional auth: attaches req.user when a valid token is present, never blocks. */
export async function optionalAuth(req, res, next) {
  if (!req.headers.authorization) return next();
  return verifyToken(req, { status: () => ({ json: () => next() }) }, next);
}

export const requireRole =
  (...roles) =>
  (req, res, next) => {
    if (!req.user) return res.status(401).json({ message: "Authentication required" });
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ message: "You do not have permission to perform this action" });
    }
    next();
  };

export const isAdmin = requireRole("admin");
export const isManager = requireRole("manager");
export const isCustomer = requireRole("customer");
