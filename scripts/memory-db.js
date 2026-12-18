// Local development helper: runs a persistent MongoDB instance without installing MongoDB.
// Usage: npm run dev:memory  ->  MONGODB_URI=mongodb://127.0.0.1:27018
import { MongoMemoryServer } from "mongodb-memory-server";
import fs from "node:fs";

const dbPath = new URL("../.localdb", import.meta.url).pathname.replace(/^\/(\w:)/, "$1");
fs.mkdirSync(dbPath, { recursive: true });

const server = await MongoMemoryServer.create({
  instance: { port: 27018, dbPath, storageEngine: "wiredTiger" },
});
console.log("Local MongoDB running at", server.getUri());
process.on("SIGINT", async () => {
  await server.stop({ doCleanup: false });
  process.exit(0);
});
