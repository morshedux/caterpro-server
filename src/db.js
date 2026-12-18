import { MongoClient, ObjectId } from "mongodb";

let client;
let db;
let connecting;

export async function connectDB() {
  if (db) return db;
  if (!connecting) {
    connecting = (async () => {
      client = new MongoClient(process.env.MONGODB_URI, { maxPoolSize: 10 });
      await client.connect();
      db = client.db(process.env.DB_NAME || "caterpro");
      await ensureIndexes(db);
      return db;
    })().catch((err) => {
      connecting = null;
      throw err;
    });
  }
  return connecting;
}

async function ensureIndexes(d) {
  await Promise.all([
    d.collection("packages").createIndex({ name: "text" }).catch(() => {}),
    d.collection("packages").createIndex({ managerId: 1 }),
    d.collection("bookings").createIndex({ customerId: 1, createdAt: -1 }),
    d.collection("bookings").createIndex({ managerId: 1, createdAt: -1 }),
    d.collection("transactions").createIndex({ transactionId: 1 }, { unique: true }),
    d.collection("transactions").createIndex({ sessionId: 1 }, { unique: true, sparse: true }),
    d.collection("reviews").createIndex({ bookingId: 1 }, { unique: true }),
    d.collection("wishlist").createIndex({ userId: 1, packageId: 1 }, { unique: true }),
    d.collection("categories").createIndex({ slug: 1 }, { unique: true }),
    d.collection("notifications").createIndex({ userId: 1, createdAt: -1 }),
  ]);
}

export const col = (name) => {
  if (!db) throw new Error("Database not connected");
  return db.collection(name);
};

/** BetterAuth stores users in the "user" collection */
export const users = () => col("user");

export function toId(id) {
  if (id instanceof ObjectId) return id;
  if (typeof id !== "string" || !ObjectId.isValid(id)) return null;
  return new ObjectId(id);
}

export { ObjectId };
