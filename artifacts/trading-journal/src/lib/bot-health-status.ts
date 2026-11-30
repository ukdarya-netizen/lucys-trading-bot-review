export type BotHealthLevel = "ok" | "warn" | "crit";
export type BotHealthOverall = "ok" | "degraded" | "critical";

export type BotHealthCheck = {
  id: string;
  title: string;
  level: BotHealthLevel;
  summary: string;
  details: string[];
  missingData?: string[];
};

/** Shared by the Bot Health page and both owner navigation layouts. */
export function getBotHealthOverallStatus(checks: readonly BotHealthCheck[] | null | undefined): BotHealthOverall {
  if (!checks?.length) return "degraded";
  if (checks.some((check) => check.level === "crit")) return "critical";
  if (checks.some((check) => check.level === "warn")) return "degraded";
  return "ok";
}

export const BOT_HEALTH_STATUS_LABEL: Record<BotHealthOverall, string> = {
  ok: "OK",
  degraded: "DEGRADED",
  critical: "CRITICAL",
};
