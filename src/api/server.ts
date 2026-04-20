/**
 * Fastify server entry point.
 *
 * Boots one `TradingEngine`, exposes REST + WebSocket, and hands the
 * process's SIGINT/SIGTERM to a graceful shutdown.
 *
 * Run directly: `npm run api` (after `npm run build`).
 */

import Fastify from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import Decimal from 'decimal.js';
import { TradingEngine } from '../core/engine.js';
import { loadConfig } from './config.js';
import { buildAuthHook } from './auth.js';
import { registerRoutes } from './routes.js';
import { registerWebSocket } from './ws.js';
import { EventHub } from './hub.js';
import { ObservabilityStore } from './store.js';
import { PersistenceWorker } from './persistence.js';

export async function createServer() {
  const config = loadConfig();
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? 'info',
      ...(process.stdout.isTTY && {
        transport: {
          target: 'pino-pretty',
          options: { colorize: true, translateTime: 'HH:MM:ss.l' },
        },
      }),
    },
    trustProxy: true,
  });

  await app.register(cors, {
    origin: config.corsOrigins.includes('*')
      ? true
      : (origin, cb) => {
          // Allow server-to-server (no Origin header) + allow-listed origins.
          if (!origin || config.corsOrigins.includes(origin)) return cb(null, true);
          cb(new Error('origin not allowed'), false);
        },
    credentials: true,
  });

  await app.register(websocket, {
    options: {
      maxPayload: 1 * 1024 * 1024, // 1 MB frames are plenty for trading traffic
    },
  });

  const engine = new TradingEngine({ stpPolicy: config.stpPolicy });
  const hub = new EventHub();
  const store = new ObservabilityStore();
  engine.on((event) => store.absorb(event));

  // ─── Seed the order books for known symbols ───────────────────────
  // The Rust engine creates an OrderBook lazily on the first submit(),
  // so an empty engine lists zero symbols at /symbols — which leaves
  // the CRM's trade terminal showing an empty dropdown. Seed the
  // well-known institutional pairs by submitting a far-out-of-money
  // LIMIT order and immediately cancelling it. The order never rests
  // visibly but the book is now in the engine's symbol table.
  //
  // Override the list with $TRADING_SEED_SYMBOLS (comma-separated) if
  // the operator wants different pairs.
  const seedSymbols = (
    process.env.TRADING_SEED_SYMBOLS ??
    'BTC/USD,ETH/USD,SOL/USD,BTC/AED,ETH/AED,USDT/USD'
  )
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  for (const symbol of seedSymbols) {
    try {
      const result = engine.submit({
        userId: 'system-seed',
        symbol,
        side: 'BUY',
        type: 'LIMIT',
        tif: 'GTC',
        // Price 0.01 is far below any reasonable institutional market;
        // won't cross, so it just sits as a resting bid.
        price: new Decimal('0.01'),
        quantity: new Decimal('0.00000001'),
      });
      const orderId = result?.order?.id;
      if (orderId) {
        // Cancel immediately so the seed order isn't visible on the book
        engine.cancel(symbol, orderId, 'symbol-seed');
      }
      app.log.info({ symbol }, 'seeded order book');
    } catch (err) {
      app.log.warn({ err, symbol }, 'failed to seed symbol');
    }
  }

  const authHook = buildAuthHook(config.jwtSecret, config.devNoAuth);
  registerRoutes(app, engine, store, { authHook });
  registerWebSocket(app, engine, hub, config);

  // Optional hourly Mongo flush — only enabled when MONGODB_URI is
  // set. Same URI as the CRM; trades + order snapshots land in the
  // `trading_trades` + `trading_orders` collections.
  let persistence: PersistenceWorker | null = null;
  if (process.env.MONGODB_URI) {
    persistence = new PersistenceWorker({
      uri: process.env.MONGODB_URI,
      ...(process.env.MONGODB_DB_NAME && { dbName: process.env.MONGODB_DB_NAME }),
      ...(process.env.PERSIST_INTERVAL_MS && {
        intervalMs: Number(process.env.PERSIST_INTERVAL_MS),
      }),
    });
    await persistence.start(engine);
  } else {
    app.log.info(
      'MONGODB_URI not set — persistence worker disabled (engine still runs, but restarts lose history).',
    );
  }

  return { app, engine, hub, store, persistence, config };
}

async function main() {
  const { app, config } = await createServer();
  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (err) {
    app.log.error({ err }, 'server failed to start');
    process.exit(1);
  }

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'shutting down');
    try {
      await app.close();
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, 'shutdown error');
      process.exit(1);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

// Only run when invoked directly, not when imported for tests.
const entry = process.argv[1] ?? '';
if (entry.endsWith('server.js') || entry.endsWith('server.ts')) {
  void main();
}
