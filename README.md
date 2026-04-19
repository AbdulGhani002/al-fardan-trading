# Al-Fardan Trading Engine

Institutional-grade matching engine for the Al-Fardan Q9 digital-asset platform.
**Rust core** (matching / order book) with a thin **TypeScript API layer**
(Fastify REST + WebSocket). Deterministic, decimal-exact, fully tested
(23 Rust + 35 TypeScript tests).

## What it does today

- **Price-time priority order book** per symbol (BTC-USD, ETH-USD, …).
- **LIMIT** + **MARKET** orders with **GTC / IOC / FOK** time-in-force.
- **Self-trade prevention** policies: `REJECT_TAKER` / `CANCEL_MAKER` / `DECREMENT`.
- **Arbitrary-precision decimals** (`rust_decimal` in the core,
  `decimal.js` at the edge) — no float-math bugs.
- **Fastify REST API** — submit / cancel / lookup orders; book snapshots.
- **WebSocket feed** — live engine events + book snapshots per symbol.
- **JWT auth** sharing the CRM's `JWT_SECRET` — users sign in once and
  the `/dashboard/trade` page just works.
- **Single-threaded, deterministic** — same inputs produce identical
  trades + book state. Makes replay + auditing trivial.

## Architecture

```
rust/
├── Cargo.toml
├── build.rs                     napi-build bootstrap
└── src/
    ├── lib.rs                   NAPI facade — TradingEngine class
    ├── types.rs                 Order / Trade / enums (napi-object, napi-string_enum)
    ├── orderbook.rs             price-time priority book (BTreeMap + VecDeque)
    ├── matching.rs              pure matching algorithm (LIMIT/MARKET/IOC/FOK/STP)
    └── tests.rs                 23 Rust unit tests

native/                          .node binary + generated d.ts (produced by build:rust)

src/
├── index.ts                     public exports
├── core/
│   ├── types.ts                 TS domain types (Decimal-based)
│   ├── native.ts                NAPI loader
│   ├── engine.ts                wrapper — Decimal<->string, events
│   └── __tests__/
│       └── engine.test.ts       26 engine tests
└── api/
    ├── server.ts                Fastify bootstrap + shutdown
    ├── config.ts                env-driven config
    ├── auth.ts                  JWT verify + Fastify preHandler
    ├── hub.ts                   in-process pub/sub for WS fan-out
    ├── routes.ts                REST endpoints
    ├── ws.ts                    WebSocket fan-out
    ├── serialize.ts             Decimal -> wire string helpers
    └── __tests__/
        └── api.test.ts          9 integration tests
```

### Why Rust core + TypeScript API?

The matching core is the hot path — cache-friendly, allocation-sensitive, and
latency-critical. Rust gives us:

- Predictable tail latency (no GC pauses).
- Zero-cost abstractions — the core compiles to tight code without needing
  to fight a JIT.
- True fixed-precision decimal via `rust_decimal` (28-digit, 16 bytes, exact).

The API layer sits at the network edge. TypeScript + Fastify gives us:

- Shared vocabulary with the CRM — same `JWT_SECRET`, same session model.
- Fast iteration on routing / validation / socket handling.
- A thin wrapper that does Decimal↔string conversion across the FFI and
  exposes the same public surface the TS tests were written against.

## Build + run

```bash
# Prerequisites:
#   - Rust (MSVC toolchain on Windows; stable on macOS/Linux)
#   - Node 20+
#   - npm

npm install                # JS deps
npm run build:rust         # compile Rust -> native/al-fardan-trading-core.<triple>.node
npm run build:ts           # compile TS   -> dist/
npm test                   # 23 Rust + 35 TS tests

# Start the API server (after a successful build):
cp .env.example .env       # then edit JWT_SECRET + CORS_ORIGINS
npm run api                # listens on $HOST:$PORT (defaults to 0.0.0.0:4010)
```

### Dev loop

```bash
npm run test:watch         # vitest in watch mode
npm run build:rust:debug   # non-release Rust build (faster)
```

## REST API

All routes below `/health` require `Authorization: Bearer <jwt>` —
signed with the same `JWT_SECRET` the CRM uses. `userId` in the
token payload is always the order's owner.

```
GET    /health                           unauth — liveness
GET    /symbols                          known symbols
GET    /book/:symbol?depth=20            top-of-book snapshot
GET    /orders/:symbol/:id               lookup own order (admin = any)
POST   /orders                           submit a new order
DELETE /orders/:symbol/:id               cancel a resting order
```

Submit body:

```json
{
  "symbol": "BTC-USD",
  "side": "BUY",
  "type": "LIMIT",
  "tif": "GTC",
  "price": "70000",
  "quantity": "0.5"
}
```

Decimals cross the wire as strings in fixed notation — never numbers.
The matching core itself uses `rust_decimal`; the wrapper uses
`decimal.js` so exactness is preserved through every hop.

## WebSocket

```
GET /ws?token=<jwt>
```

On connect, the server sends a `HELLO` plus one `BOOK_SNAPSHOT` per
known symbol. Then, for every engine event, it broadcasts:

```json
{ "type": "ENGINE_EVENT", "event": { "type": "TRADE", "trade": {...} } }
{ "type": "BOOK_SNAPSHOT", "symbol": "BTC-USD", "snapshot": {...} }
```

## CRM integration

The `al-fardan-crm` repo has a `/dashboard/trade` page that hits this
service directly — same JWT, same user. Set these in the CRM's
`.env.local`:

```
NEXT_PUBLIC_TRADING_API_URL=http://localhost:4010
NEXT_PUBLIC_TRADING_WS_URL=ws://localhost:4010/ws
```

And ensure `JWT_SECRET` matches on both sides.

## Design principles

1. **Correctness > cleverness.** Every matching path has a test that's the
   spec. Fix a bug in production, land a test that would have caught it.
2. **Deterministic.** Same inputs → same outputs. No randomness in the
   engine. Event order is append-only and reproducible.
3. **No hidden floats.** Rust uses `rust_decimal`, TypeScript uses
   `decimal.js`, the wire uses strings. The `0.1 + 0.2 !== 0.3` trap is
   a disqualifying bug for a custodian.
4. **Single-threaded core.** The engine itself never runs concurrently.
   Multiplexing happens at the API layer; this keeps ordering semantics
   tight.
5. **JWT shared with the CRM.** No second login. If a user has a valid
   session in the CRM, they can trade.

## Roadmap

### Phase 2 — persistence + clustering
- [ ] Postgres append-only journal of every `EngineEvent` for replay + audit.
- [ ] Boot-time replay into a fresh engine so state is recovered exactly.
- [ ] Cluster mode: symbol-sharded Fastify instances behind an nginx
      upstream, each owning its own engine.

### Phase 3 — settlement integration
- [ ] Fireblocks MPC: on TRADE, initiate internal-transfer between user
      sub-accounts inside a single Fireblocks structure.
- [ ] Balance + holdings sync back into the CRM's Mongo collections.

### Phase 4 — transparency + compliance
- [ ] Daily proof-of-reserves snapshot published to a public URL.
- [ ] Hash-chained audit log (user-verifiable).
- [ ] Admin freeze / circuit-breaker controls for market events.

## License

UNLICENSED — proprietary to Al-Fardan Q9.
