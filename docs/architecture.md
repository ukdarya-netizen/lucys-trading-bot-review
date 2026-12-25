# Architecture

One Node.js process (`artifacts/api-server`) serves the web app's API and runs the trading executor.
PostgreSQL holds the ledger; BingX is reached only through `executor/bingx.ts`.

## Signal → position

```
source bot ──POST /api/trading/signals──▶ intake.ts ──▶ ex_inbox (stored once, 202 at once)
           ──POST /api/trading/commands─▶            └─▶ engine.onSignal / onCommand
                                                            │ for every account that trades this source
                                                            ▼
                                       isolated 10x → limit IOC entry with the source stop attached
                                       → liquidation beyond the stop (margin top-up) → partial take /
                                         take order for the chosen strategy → ex_trades, ex_events
```

- **intake.ts** identifies the source by its `x-trading-token`, validates the body and stores it in
  `ex_inbox` before answering, so a retry never opens a second trade.
- **engine.ts** is the state machine of a trade (`opening → open → closing → closed`, or `skipped` /
  `failed`). Work on one symbol never waits for another symbol or account.
- **plan.ts** holds the pure calculations: size, entry price cap, stop / take levels, margin top-up,
  the exit plan of each strategy (`cabRealExitPolicy`, Nihilist strategies).
- **accounts.ts** loads who trades: the owner's account per bot (PAPER / VST / REAL) and every approved
  subscriber with his own encrypted key, sources, size and strategy.
- **trading-controls.ts** decides per account and signal whether a new entry is allowed (published
  deployment only, bot switched on, subscriber approved and within his subscription). Its global switch for
  all subscribers is changed through `POST /api/journal/executor/trading-controls` (owner only).

## Keeping positions right

- Every 20 s each account is reconciled with BingX (`engine.reconcileAll`): closes by stop / take /
  liquidation / by hand are booked with the real exit; a missing stop or take is placed again.
- Every 60 s, while a source has an open trade, its position sync is read (`index.ts syncSource`) as a
  backup to the commands.
- `paper.ts` / `sim-exchange.ts` give PAPER accounts the same engine against a simulated exchange; the
  tests use the same simulator behind a local HTTP server (`fake-bingx.ts`).

## Web app and API

- `routes/journal.ts` — owner check (`/journal/access`); all other `/journal/*` routes are owner-only.
- `routes/executor.ts` — the owner's executor pages: status, Bot Health, signals, trades, settings of
  each bot, the sources' own strategy reports (the last good answer is kept by `executor/report-cache.ts`).
- `routes/subscribers.ts` — the owner's subscriber pages (list with balances, profile, decisions).
- `routes/me.ts` — a subscriber's own cabinet (key, account, strategy, sources, size, trading on/off).
- `lib/subscriber-bot.ts` — the subscribers' Telegram bot (requests, decisions, subscription end).

## Data

Schema in `lib/db/src/schema`. Executor tables (created by `executor/store.ts` and its neighbours):
`ex_inbox`, `ex_trades`, `ex_events`, `ex_source_settings`, `ex_owner_account`, `ex_btc_settings`,
`ex_paper_state`, `ex_strategy_results`, `ex_tg_outbox`. The subscriber and owner-strategy tables are
ensured at start by `lib/runtime-tables.ts`, the same in development and production. The schema also keeps
the tables of the bot that preceded the executor: they hold history in production, and a schema without
them would make `drizzle-kit push` drop them.
