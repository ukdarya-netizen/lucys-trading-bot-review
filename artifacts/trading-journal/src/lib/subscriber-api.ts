// Small JSON client for the subscriber endpoints (same-origin session cookie).
export type Subscription = {
  id: number;
  status: "pending" | "approved" | "rejected" | "blocked";
  email: string | null;
  name: string | null;
  requestedAt: string;
  strategy: string | null;
  patternExit: string | null;
  patterns: string[];
  strategyText: string | null;
  apiKeyLast4: string | null;
  apiKeyVerifiedAt: string | null;
  apiKeyError: string | null;
  positionSettings: PositionSettings;
  tradingAccount: "vst" | "real";
  realAllowed: boolean;
  realKeyVerifiedAt: string | null;
  keyIsOwnerMain: boolean;
  tradingEnabled: boolean;
  tradingStartedAt: string | null;
  telegramChatId: string | null;
  telegramUsername: string | null;
  /** The owner's own cabinet: unlimited access, no date (owner 2026-11-09). */
  isOwner?: boolean;
  subscribedUntil: string | null;
  subscriptionEnded: boolean;
  tradeSources: string[];
};

export type TradingReadiness = {
  canStart: boolean;
  checks: Array<{
    id: string;
    label: string;
    ready: boolean;
    blocking: boolean;
    detail: string;
  }>;
};

export type PositionSettings = {
  allocationMode: "percent" | "amount";
  allocationValue: number;
  leverage: number;
  marginMode: "ISOLATED" | "CROSSED";
};

export type PositionChoices = {
  leverage: number[];
  allocation: { percent: { min: number; max: number }; amount: { min: number; max: number } };
};

/** "1% от баланса · изолированная · 10x" */
export function positionSettingsText(s: PositionSettings, account: "vst" | "real" = "vst"): string {
  const size = s.allocationMode === "percent" ? `${s.allocationValue}% от баланса`
    : `${s.allocationValue} ${account === "real" ? "USDT" : "VST"}`;
  return `${size} · ${s.marginMode === "CROSSED" ? "кросс" : "изолированная"} · ${s.leverage}x`;
}

export class ApiFailure extends Error {
  constructor(message: string, readonly code: string, readonly status: number) { super(message); }
}

export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method: init.method ?? "GET",
    credentials: "same-origin",
    headers: init.body === undefined ? undefined : { "content-type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const data = await response.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
  if (!response.ok) {
    throw new ApiFailure(data?.error?.message ?? "Не удалось выполнить запрос", data?.error?.code ?? "error", response.status);
  }
  return data as T;
}

/** Plain-language state of the subscriber's trading (the executor trades every approved, switched-on account). */
export function runtimeText(sub: Subscription): { text: string; tone: "ok" | "wait" | "bad" | "off" } {
  return sub.tradingEnabled
    ? { text: "Работает: ждёт сигналы выбранных ботов и ведёт сделки", tone: "ok" }
    : { text: "Торговля выключена: новые сделки не открываются", tone: "off" };
}
