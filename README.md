# Lucy's Trading Bot

Automated execution of trading signals on BingX USDT perpetual futures. The bot receives signals and
position updates from three signal sources and trades them on the owner's and each subscriber's own
BingX account:

| Source | Channel | Sides |
| --- | --- | --- |
| Crypto Alts Bullet (CAB) | @cryptoaltsbullet | long |
| Nihilyst Crypto Trading | @nihilystcryptotrading | long / short |
| Bitcoin Margin Master | @bitcoinmarginmaster | long / short (BTC) |

Every account trades on one of three accounts per bot: **PAPER** (simulated exchange), **VST** (BingX demo)
or **REAL** (BingX, real money; for subscribers only when the owner allows it).

## Repository

```
artifacts/
  api-server/          Express API + trading executor (one Node process)
    src/executor/      the executor: intake, engine, BingX client, accounts, plans, health
    src/routes/        HTTP routes: owner journal, subscriber cabinet, executor views
    src/lib/           subscribers, keys, strategies, Telegram, security monitor
  trading-journal/     React (Vite) web app: owner journal and subscriber cabinet
  mockup-sandbox/      Replit design canvas (not deployed)
lib/
  db/                  PostgreSQL schema (Drizzle) and the connection pool
  api-spec/            OpenAPI contract for the endpoints with generated clients
  api-zod/             generated Zod schemas (server side)
  api-client-react/    generated React Query client (web app)
scripts/               Replit post-merge hook, GitHub source sync
docs/                  architecture and operations notes
```

See [docs/architecture.md](docs/architecture.md) for how a signal becomes a position.

## Development

Node.js 24 and pnpm 10.

```
pnpm install
pnpm run typecheck                                   # all packages
pnpm --filter @workspace/api-server run build        # server bundle (esbuild)
pnpm --filter @workspace/trading-journal run build   # web app
DATABASE_URL=postgres://…@localhost/… pnpm --filter @workspace/api-server test
```

The server tests run against a local PostgreSQL (they create and empty their own tables) and a
simulated BingX; they never reach an exchange, a signal source or Telegram.

## Configuration

All credentials live in Replit Secrets, never in the repository: the database URL, Clerk keys,
`JOURNAL_OWNER_USER_ID`, the sources' intake tokens, the Telegram bot tokens, `SUBSCRIBER_KEYS_SECRET`
(encryption of BingX keys at rest). Non-secret switches are in `.replit`:

- `EXECUTOR_V2=1` — the executor runs and accepts signals; otherwise signals are refused (HTTP 503).
- `EXECUTOR_SUBSCRIBERS=1` (production only) — subscribers' accounts trade.

## Safety

- Orders are sent only by the published deployment (`REPLIT_DEPLOYMENT=1`); development never trades.
- Every position is opened isolated with its stop attached to the entry order; protective orders are
  re-checked on every reconcile pass (20 s).
- Subscriber API keys are checked to have no withdraw / transfer permission and are stored
  AES-256-GCM encrypted.
- No entry when the BingX price is more than 3 % away from the source's price at the signal.
