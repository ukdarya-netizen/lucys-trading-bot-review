/**
 * State of the running executor in this process, shared by the start code (index.ts) and the owner's
 * status / Bot Health views (status.ts, health.ts). Nothing here is persisted.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Executor } from "./engine";
import type { createPaperFetch } from "./paper";

export type SyncState = { at: number | null; ok: boolean | null; error: string | null };
export type ReconcilePass = {
  at: number | null; ms: number | null; ok: boolean | null; error: string | null;
  accounts: Array<{ id: string; label: string; ok: boolean; error: string | null }>;
};

export const S = {
  executor: null as Executor | null,
  handler: null as ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | null,
  paperFetch: null as ReturnType<typeof createPaperFetch> | null,
  /** Last position-sync result per source. */
  syncState: {} as Record<string, SyncState>,
  /** Bot Health (owner 2026-11-03): when the process loaded, when the executor started, the last reconcile pass. */
  serviceLoadedAt: Date.now(),
  startedAt: null as number | null,
  lastReconcile: { at: null, ms: null, ok: null, error: null, accounts: [] } as ReconcilePass,
  missingBotPositionSince: new Map<number, number>(),
  healthDbReadErrors: [] as number[],
  liveCache: null as { at: number; prices: Map<string, number>; balances: Map<string, { equity: number; available: number } | null> } | null,
};
