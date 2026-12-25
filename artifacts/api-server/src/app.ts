import express, { type Express, type NextFunction, type Request, type Response } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import { clerkMiddleware } from "@clerk/express";
import { publishableKeyFromHost } from "@clerk/shared/keys";
import router from "./routes";
import { executorEnabled, executorRequestHandler } from "./executor";
import { INTAKE_PATHS } from "./executor/intake";
import { logger } from "./lib/logger";
import { clerkLoginBruteForceGuard, securityAuditMiddleware } from "./lib/security-monitor";
import {
  CLERK_PROXY_PATH,
  clerkProxyMiddleware,
  getClerkProxyHost,
} from "./middlewares/clerkProxyMiddleware";

const app: Express = express();

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
app.use(securityAuditMiddleware);
app.use(
  CLERK_PROXY_PATH,
  express.json({ limit: "64kb" }),
  express.urlencoded({ extended: false, limit: "64kb" }),
  clerkLoginBruteForceGuard,
  clerkProxyMiddleware(),
);
app.use(cors({ credentials: true, origin: true }));
// Signals and commands from the sources go straight to the executor, before the JSON parser
// consumes the raw body (the intake reads it itself and identifies the source by its x-trading-token).
app.use((req, res, next) => {
  if (req.method === "POST" && INTAKE_PATHS.has(req.path)) {
    if (executorEnabled()) executorRequestHandler(req, res);
    else res.status(503).json({ error: "executor_disabled" });
    return;
  }
  next();
});
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use(
  clerkMiddleware((req) => ({
    publishableKey: publishableKeyFromHost(
      getClerkProxyHost(req) ?? "",
      process.env.CLERK_PUBLISHABLE_KEY,
    ),
  })),
);

app.use("/api", router);

app.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
  if (req.path === "/api/trading/signals" && error && typeof error === "object" &&
      "type" in error && error.type === "entity.parse.failed") {
    req.log.warn({ rejectCode: "MALFORMED_JSON" }, "Trading signal rejected at intake");
    res.status(400).json({ error: "MALFORMED_JSON" });
    return;
  }
  next(error);
});

export default app;
