import dotenv from "dotenv";
import mongoose from "mongoose";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.js";

dotenv.config({ path: fileURLToPath(new URL("./.env", import.meta.url)) });

class StartupConfigurationError extends Error {}

function getPort(value) {
  if (value === undefined || value.trim() === "") {
    return 3000;
  }
  if (!/^\d+$/.test(value)) {
    throw new StartupConfigurationError("PORT must be an integer between 1 and 65535.");
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new StartupConfigurationError("PORT must be an integer between 1 and 65535.");
  }
  return port;
}

async function startServer() {
  const mongoUri = process.env.MONGODB_URI?.trim();
  if (!mongoUri) {
    throw new StartupConfigurationError("MONGODB_URI is required.");
  }

  const port = getPort(process.env.PORT);
  await mongoose.connect(mongoUri);

  const app = createApp();
  await new Promise((resolve, reject) => {
    const server = app.listen(port, resolve);
    server.once("error", reject);
  });

  console.log(`CloudBill Guard API listening on port ${port}.`);
}

startServer().catch((error) => {
  if (error instanceof StartupConfigurationError) {
    console.error(`CloudBill Guard startup failed: ${error.message}`);
  } else {
    console.error(
      "CloudBill Guard startup failed during database connection or HTTP startup.",
      error?.name ?? "Error",
    );
  }
  process.exitCode = 1;
});