import type { Request, RequestHandler } from "express";
import { logger } from "./logger";

export type SecurityEventKind =
  | "login_failed"
  | "blocked_account"
  | "invalid_token"
  | "forbidden"
  | "webhook_bad_secret"
  | "trading_bad_auth"
  | "rate_limited";

type SecurityEvent = {
  at: number;
  kind: SecurityEventKind;
  ip: string;
  path: string;
  email?: string;
};

const MAX_EVENTS = 20_000;
const KEEP_MS = 7 * 24 * 60 * 60_000;
const WINDOW_MS = 15 * 60_000;
const IP_LOGIN_LIMIT = 5;
const ACCOUNT_LOGIN_LIMIT = 10;
const SPIKE_WINDOW_MS = 10 * 60_000;
const SPIKE_LIMIT = 10;
const startedAt = Date.now();
const events: SecurityEvent[] = [];

const labels: Record<SecurityEventKind, string> = {
  login_failed: "ошибка входа через Clerk",
  blocked_account: "заблокированный / неодобренный / истёкший доступ",
  invalid_token: "недействительный токен",
  forbidden: "нет доступа",
  webhook_bad_secret: "вебхук Telegram с неверным секретом",
  trading_bad_auth: "сигнал или команда без верного токена",
  rate_limited: "запрос заблокирован защитой от перебора",
};

const securitySignalKinds = new Set<SecurityEventKind>([
  "login_failed",
  "webhook_bad_secret",
  "trading_bad_auth",
  "rate_limited",
]);

/** The hosting proxy appends the client address to X-Forwarded-For. */
export function clientIp(req: Request): string {
  const forwarded = req.get("x-forwarded-for");
  const hops = forwarded?.split(",").map((part) => part.trim()).filter(Boolean) ?? [];
  return hops.at(-1) || req.socket?.remoteAddress || "unknown";
}

function requestPath(req: Request): string {
  return (req.originalUrl.split("?")[0] ?? "").replace(/\/+$/, "") || "/";
}

function isClerkPasswordAttempt(req: Request): boolean {
  return req.method.toUpperCase() === "POST" &&
    /\/__clerk\/v\d+\/client\/sign_ins(?:\/|$)/i.test(requestPath(req));
}

function loginEmail(req: Request): string | undefined {
  const body = req.body as Record<string, unknown> | undefined;
  const value = body?.identifier ?? body?.email ?? body?.emailAddress;
  if (typeof value !== "string") return undefined;
  const email = value.trim().toLowerCase();
  return email.includes("@") && email.length <= 320 ? email : undefined;
}

function retryAfterSeconds(
  predicate: (event: SecurityEvent) => boolean,
  limit: number,
  now: number,
): number | null {
  const hits: number[] = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.at < now - WINDOW_MS) break;
    if (predicate(event)) hits.push(event.at);
  }
  if (hits.length < limit) return null;
  return Math.max(1, Math.ceil((hits[limit - 1]! + WINDOW_MS - now) / 1000));
}

function prune(now: number): void {
  const cutoff = now - KEEP_MS;
  while (events.length && (events[0]!.at < cutoff || events.length >= MAX_EVENTS)) {
    events.shift();
  }
}

function maskEmail(email?: string): string | undefined {
  if (!email) return undefined;
  const [local, domain] = email.toLowerCase().trim().split("@");
  if (!local || !domain) return undefined;
  return `${local.slice(0, 2)}***@${domain}`;
}

function countSince(predicate: (event: SecurityEvent) => boolean, since: number): number {
  let count = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.at < since) break;
    if (predicate(event)) count++;
  }
  return count;
}

function classify(req: Request, status: number): SecurityEventKind {
  const path = requestPath(req);
  if (isClerkPasswordAttempt(req)) return "login_failed";
  if (path === "/api/telegram/webhook") return "webhook_bad_secret";
  if (
    path === "/api/me" ||
    path.startsWith("/api/me/") ||
    path.startsWith("/api/journal/subscribers/")
  ) {
    return status === 403 ? "blocked_account" : "invalid_token";
  }
  if (
    path.startsWith("/api/trading/") ||
    path.startsWith("/api/bot/api/trading/")
  ) {
    return status === 401 ? "trading_bad_auth" : "forbidden";
  }
  return status === 401 ? "invalid_token" : "forbidden";
}

export function recordSecurityEvent(
  kind: SecurityEventKind,
  req: Request,
  email?: string,
  status = 401,
): void {
  const now = Date.now();
  const ip = clientIp(req);
  const path = requestPath(req);
  events.push({ at: now, kind, ip, path, email: email?.toLowerCase().trim() });
  prune(now);

  // Never include credentials, request bodies, or raw emails in application logs.
  logger.warn({ kind, ip, path, status }, "Rejected request recorded");
}

/** Called for 4xx responses from Clerk's password sign-in endpoint (including 422). */
export function recordClerkLoginFailure(req: Request, status: number): void {
  if (!isClerkPasswordAttempt(req) || status < 400 || status >= 500) return;
  recordSecurityEvent("login_failed", req, loginEmail(req), status);
}

/** Rate limit only Clerk sign-in POSTs; machine intake routes are never throttled. */
export const clerkLoginBruteForceGuard: RequestHandler = (req, res, next) => {
  if (!isClerkPasswordAttempt(req)) {
    next();
    return;
  }

  const now = Date.now();
  const ip = clientIp(req);
  const email = loginEmail(req);
  let retryAfter = retryAfterSeconds(
    (event) => event.kind === "login_failed" && event.ip === ip,
    IP_LOGIN_LIMIT,
    now,
  );
  if (retryAfter === null && email) {
    retryAfter = retryAfterSeconds(
      (event) => event.kind === "login_failed" && event.email === email,
      ACCOUNT_LOGIN_LIMIT,
      now,
    );
  }
  if (retryAfter === null) {
    next();
    return;
  }

  res.setHeader("Retry-After", String(retryAfter));
  recordSecurityEvent("rate_limited", req, email, 429);
  res.status(429).json({
    error: {
      code: "too_many_login_attempts",
      message: `Слишком много неудачных попыток входа. Повторите через ${Math.ceil(retryAfter / 60)} мин.`,
    },
  });
};

export const securityAuditMiddleware: RequestHandler = (req, res, next) => {
  res.on("finish", () => {
    if (res.statusCode !== 401 && res.statusCode !== 403) return;
    // Clerk's proxy response hook records these, including its 422 password failures.
    if (isClerkPasswordAttempt(req)) return;
    recordSecurityEvent(classify(req, res.statusCode), req, undefined, res.statusCode);
  });
  next();
};

export type SecurityHealth = {
  level: "ok" | "warn" | "crit";
  reasons: string[];
  sinceStart: string;
  clerkSecretSet: boolean;
  signingProvider: "Clerk";
  rejected1h: number;
  counts24h: Array<{ kind: SecurityEventKind; label: string; count: number }>;
  topIps24h: Array<{ ip: string; count: number; lastAt: string; kinds: string[] }>;
  activeLocks: string[];
  lastEvents: Array<{
    at: string;
    label: string;
    ip: string;
    path: string;
    email?: string;
  }>;
};

/** Live counters are intentionally volatile and reset when this process restarts. */
export function getSecurityHealth(): SecurityHealth {
  const now = Date.now();
  prune(now);
  const day = events.filter((event) => event.at >= now - 24 * 60 * 60_000);
  const byKind = new Map<SecurityEventKind, number>();
  const byIp = new Map<string, { count: number; lastAt: number; kinds: Set<SecurityEventKind> }>();

  for (const kind of Object.keys(labels) as SecurityEventKind[]) byKind.set(kind, 0);
  for (const event of day) {
    byKind.set(event.kind, (byKind.get(event.kind) ?? 0) + 1);
    const entry = byIp.get(event.ip) ?? { count: 0, lastAt: 0, kinds: new Set<SecurityEventKind>() };
    entry.count++;
    entry.lastAt = Math.max(entry.lastAt, event.at);
    entry.kinds.add(event.kind);
    byIp.set(event.ip, entry);
  }

  const lockIps = new Set(
    events
      .filter((event) => event.kind === "login_failed" && event.at >= now - WINDOW_MS)
      .map((event) => event.ip),
  );
  const activeLocks = [...lockIps].filter((ip) =>
    countSince(
      (event) => event.kind === "login_failed" && event.ip === ip,
      now - WINDOW_MS,
    ) >= IP_LOGIN_LIMIT,
  ).map((ip) => `Вход через Clerk закрыт для IP ${ip}`);
  const lockEmails = new Set(
    events
      .filter((event) => event.kind === "login_failed" && event.email && event.at >= now - WINDOW_MS)
      .map((event) => event.email!),
  );
  for (const email of lockEmails) {
    if (countSince(
      (event) => event.kind === "login_failed" && event.email === email,
      now - WINDOW_MS,
    ) >= ACCOUNT_LOGIN_LIMIT) {
      activeLocks.push(`Вход в аккаунт ${maskEmail(email)} закрыт`);
    }
  }

  const recentSpikeIp = [...new Set(events.map((event) => event.ip))].find((ip) =>
    countSince(
      (event) => event.ip === ip && securitySignalKinds.has(event.kind),
      now - SPIKE_WINDOW_MS,
    ) >= SPIKE_LIMIT,
  );
  const clerkSecretSet = Boolean(process.env.CLERK_SECRET_KEY?.trim());
  const reasons: string[] = [];
  let level: SecurityHealth["level"] = "ok";
  if (!clerkSecretSet && process.env.NODE_ENV === "production") {
    level = "crit";
    reasons.push("CLERK_SECRET_KEY не задан — сервер не сможет проверить вход через Clerk");
  }
  if (recentSpikeIp) {
    level = "crit";
    reasons.push(`Всплеск отклонённых запросов с IP ${recentSpikeIp}`);
  }
  if (activeLocks.length) {
    level = "crit";
    reasons.push(...activeLocks);
  }
  const failures24h = day.filter((event) => securitySignalKinds.has(event.kind)).length;
  if (level === "ok" && failures24h >= 3) {
    level = "warn";
    reasons.push(`${failures24h} отклонённых попыток за 24 часа`);
  }

  return {
    level,
    reasons,
    sinceStart: new Date(startedAt).toISOString(),
    clerkSecretSet,
    signingProvider: "Clerk",
    rejected1h: countSince(() => true, now - 60 * 60_000),
    counts24h: [...byKind].map(([kind, count]) => ({ kind, label: labels[kind], count })),
    topIps24h: [...byIp.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 5)
      .map(([ip, entry]) => ({
        ip,
        count: entry.count,
        lastAt: new Date(entry.lastAt).toISOString(),
        kinds: [...entry.kinds].map((kind) => labels[kind]),
      })),
    activeLocks,
    lastEvents: events.slice(-10).reverse().map((event) => ({
      at: new Date(event.at).toISOString(),
      label: labels[event.kind],
      ip: event.ip,
      path: event.path,
      ...(maskEmail(event.email) ? { email: maskEmail(event.email) } : {}),
    })),
  };
};
