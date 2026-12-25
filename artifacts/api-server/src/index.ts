import app from "./app";
import { logger } from "./lib/logger";
import { executorEnabled, startExecutor } from "./executor";
import { startStrategyResults } from "./executor/strategy-results";
import { startSubscriberBot } from "./lib/subscriber-bot";
import { pool } from "@workspace/db";
import { ensureRuntimeTables } from "./lib/runtime-tables";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

const server = app.listen(port, (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening");
});

// Same tables in development and production (see lib/runtime-tables.ts).
void ensureRuntimeTables(pool).catch((err: unknown) => {
  logger.error({ err }, "Runtime tables could not be ensured");
});

// Owner 2026-11-16: the bot's own results of every strategy on the signals it received (production only).
startStrategyResults((msg, extra) => (extra ? logger.warn({ err: extra }, msg) : logger.info(msg)));

// Trading executor (EXECUTOR_V2=1 is the master switch; without it no signal is accepted).
if (executorEnabled()) {
  void startExecutor((msg, extra) => (extra ? logger.warn({ err: extra }, msg) : logger.info(msg))).catch((err: unknown) => {
    logger.fatal({ err }, "Executor could not start");
    process.exit(1);
  });
} else logger.warn("Executor is off: EXECUTOR_V2 is not 1, signals are refused");

const shutdown = () => { server.close(); };
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

// Subscribers' Telegram (owner 2026-11-03): request buttons for the owner, subscription messages, subscription end.
startSubscriberBot((msg, extra) => (extra ? logger.warn({ err: extra }, msg) : logger.info(msg)));
