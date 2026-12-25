# Lucy's Trading Bot

Executes the signals of three signal bots — Crypto Alts Bullet (CAB), Nihilyst Crypto Trading and
Bitcoin Margin Master — on BingX USDT perpetual futures, for the owner and approved subscribers.
Architecture: `README.md` and `docs/architecture.md`.

## Rules for the agent

- Do not change the database schema (`lib/db/src/schema`) and do not run `drizzle-kit push` / `push-force`
  without the owner's separate approval. The schema still lists the old bot's tables on purpose: they exist
  in production with history, and dropping them from the schema would make a push delete them.
- Do not publish. The owner publishes herself after a read-only schema comparison.
- Do not touch Secrets and never put credentials in code, chat or GitHub.
- Development must not make requests to BingX, the signal sources or Telegram. Trading happens only in
  the published deployment (`REPLIT_DEPLOYMENT=1`); development never sends orders.
- Do not run the database-backed tests against a shared database: they create and empty their own tables.
- Keep `EXECUTOR_V2=1`. Without it the executor does not start and signals are refused (HTTP 503).

## Run & check

- `pnpm --filter @workspace/api-server run dev` — API + executor (development, no trading)
- `pnpm run typecheck` — all packages
- `pnpm --filter @workspace/api-server run build`, `pnpm --filter @workspace/trading-journal run build`
- `pnpm --filter @workspace/api-spec run codegen` — regenerate the clients after changing `lib/api-spec/openapi.yaml`

## Stack

pnpm workspaces, Node.js 24, TypeScript 5.9, Express 5, PostgreSQL + Drizzle, React + Vite, Clerk,
Zod, Orval, esbuild.

## Configuration

- Secrets: `DATABASE_URL`, Clerk keys, `JOURNAL_OWNER_USER_ID`, `TRADING_INGEST_TOKEN` (CAB),
  `NIHILIST_TRADING_TOKEN`, `BTC_TRADING_TOKEN`, Telegram bot tokens, `SUBSCRIBER_KEYS_SECRET`.
- `.replit` userenv: `EXECUTOR_V2`, `EXECUTOR_SUBSCRIBERS` (production only), `EXECUTOR_OWNER_VST`,
  `SUBSCRIBER_BOT_IN_DEV`, the sources' position-sync URLs.

## Product decisions

- The journal has exactly one owner, identified by `JOURNAL_OWNER_USER_ID`; every `/journal` route except
  `/journal/access` is owner-only. Other signed-in people get the subscriber cabinet after the owner approves them.
- Each bot has its own owner account: PAPER, VST or REAL. Subscribers trade VST, or REAL when the owner allows it.
- Positions are isolated 10x with the source's stop attached to the entry; margin is added at once until the
  liquidation price is beyond the stop.
- Subscriber BingX keys must have no transfer / withdraw permission (4, 5, 7) and are stored AES-256-GCM
  encrypted with `SUBSCRIBER_KEYS_SECRET`.
- Everything a subscriber reads uses the bots' public names; the owner's own texts use CAB / Нигилист / Bitcoin MM.
