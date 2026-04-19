# Al-Fardan Trading Engine

Institutional-grade matching engine for the Al-Fardan Q9 digital-asset platform.
Pure TypeScript, zero external services, deterministic, and fully unit-tested.

This is the **core system** — the matching engine itself. API / persistence /
CRM-integration / market-data feeds live in separate packages that will be
added in subsequent sessions.

## What it does today

- **Price-time priority order book** per symbol (BTC-USD, ETH-USD, …).
- **LIMIT** + **MARKET** orders with **GTC / IOC / FOK** time-in-force.
- **Self-trade prevention** policies: `REJECT_TAKER` / `CANCEL_MAKER` / `DECREMENT`.
- **Arbitrary-precision decimals** (via `decimal.js`) — no float-math bugs.
- **Event stream** — every accept/trade/update/cancel is emitted for downstream
  persistence, websocket broadcast, metrics, audit.
- **Single-threaded, deterministic** — given the same inputs, produces the same
  trades + book state every time. Makes replay + auditing trivial.

## Architecture

```
src/
├── index.ts                       public exports
└── core/
    ├── types.ts                   Order / Trade / Side / OrderType / TIF / events
    ├── orderbook.ts               price-time priority book (binary-search + linked lists)
    ├── matching.ts                pure matching algorithm (stateless, deterministic)
    ├── engine.ts                  TradingEngine (one book per symbol + event emitter)
    └── __tests__/
        └── engine.test.ts         26 tests covering every path
```

### Why TypeScript and not Rust?
For the matching engine specifically, Rust would give us zero-GC latency and
predictable tail-latency — both nice properties. But:

- Node handles hundreds-to-thousands of orders/sec per thread comfortably, which
  covers years of expected volume for a private-venue GCC custodian.
- TypeScript matches the CRM / chatbot / marketing-site stack — one language
  to maintain, easier for Abdul to extend.
- When we hit scale limits, we migrate this engine behind the same `TradingEngine`
  interface to a Rust microservice. The event-stream contract doesn't change.

## Quick start

```bash
npm install        # one-time
npm test           # run 26 unit tests
npm run typecheck  # strict TypeScript
npm run build      # emit .d.ts + .js into ./dist
```

## Usage sketch

```ts
import Decimal from 'decimal.js';
import { TradingEngine } from '@al-fardan/trading';

const engine = new TradingEngine({ stpPolicy: 'REJECT_TAKER' });

// subscribe to events
engine.on((ev) => {
  if (ev.type === 'TRADE') console.log(`Trade: ${ev.trade.quantity} @ ${ev.trade.price}`);
});

// Seller puts a resting LIMIT on the book
engine.submit({
  userId: 'alice',
  symbol: 'BTC-USD',
  side: 'SELL',
  type: 'LIMIT',
  tif: 'GTC',
  price: new Decimal('70000'),
  quantity: new Decimal('1'),
});

// Buyer crosses — produces a trade
const res = engine.submit({
  userId: 'bob',
  symbol: 'BTC-USD',
  side: 'BUY',
  type: 'MARKET',
  tif: 'IOC',
  quantity: new Decimal('0.5'),
});

console.log(res.trades);         // [ { price: 70000, quantity: 0.5, ... } ]
console.log(res.order.status);   // 'FILLED'
console.log(engine.snapshot('BTC-USD').asks);
```

## Roadmap (next sessions)

### Phase 2 — API + persistence
- [ ] REST API (Fastify + Zod validation): `POST /orders`, `DELETE /orders/:id`,
      `GET /book/:symbol`, `GET /trades/:symbol`.
- [ ] WebSocket feed: live book deltas + trade prints.
- [ ] Postgres append-only journal of every `EngineEvent` for replay + audit.
- [ ] Boot-time replay: on restart, re-play journal into a fresh engine so
      state is recovered exactly.

### Phase 3 — CRM integration
- [ ] JWT auth using the CRM's session-signing key (shared secret).
- [ ] Fireblocks MPC settlement: on TRADE event, initiate internal-transfer
      between user sub-accounts within a single Fireblocks structure.
- [ ] Balance + holdings sync back to the CRM's Mongo collections.
- [ ] Dashboard page at `/dashboard/trade` consuming the WS feed.

### Phase 4 — Transparency + compliance
- [ ] Daily proof-of-reserves snapshot published to a public URL.
- [ ] Hash-chained audit log (user-verifiable).
- [ ] Admin freeze / circuit-breaker controls for market events.

## Design principles

1. **Correctness > cleverness.** Every matching path has a test that's the
   spec. Fix a bug in production, land a test that would have caught it.
2. **Deterministic.** Same inputs → same outputs. No randomness in the
   engine. Event order is append-only and reproducible.
3. **Immutable updates.** Orders are never mutated in place. The engine
   reads, composes a new state, and emits it. Makes the journal trivial.
4. **No hidden floats.** Everything monetary uses `decimal.js`. The
   `0.1 + 0.2 !== 0.3` trap is a disqualifying bug for a custodian.
5. **Single-threaded core.** The engine itself never runs concurrently.
   Multiplexing happens at the API layer via a queue/actor; this keeps
   ordering semantics tight.

## License

UNLICENSED — proprietary to Al-Fardan Q9.
