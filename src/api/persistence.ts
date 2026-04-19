/**
 * Hourly persistence worker.
 *
 * On a schedule (default: every 60 minutes), flush the in-memory
 * observability store into MongoDB:
 *
 *   - trades:   append every new TRADE event since the last flush.
 *                One document per trade; composite-unique on
 *                {symbol, id} so replaying is idempotent.
 *   - orders:   upsert the latest state of every order we've touched
 *                (terminal + open). The order.id is the primary key.
 *
 * The trading service stays the source of truth for live matching;
 * Mongo is the durable tail for reporting, audit, and cold history
 * beyond the store's 1h retention window. If Mongo is unreachable
 * we log + skip the flush — never crash the process or block the
 * engine.
 *
 * Configured via MONGODB_URI (same URI the CRM uses). If the env is
 * missing, the worker stays dormant and prints a one-time notice.
 */

import { MongoClient, type Collection, type Db, type IndexSpecification } from 'mongodb';
import type { TradingEngine } from '../core/engine.js';
import type { Trade, EngineEvent, Order } from '../core/types.js';
import type { WireOrder, WireTrade } from './serialize.js';
import { serializeOrder, serializeTrade } from './serialize.js';

const DEFAULT_INTERVAL_MS = 60 * 60 * 1000; // 1h
const DB_NAME_DEFAULT = 'alfardan-crm';

export interface PersistenceConfig {
  /** Mongo connection string. Same as the CRM's. */
  uri: string;
  /** Database name (defaults to alfardan-crm). */
  dbName?: string;
  /** Flush interval in ms. Defaults to 1h. */
  intervalMs?: number;
  /** Collection name for trades (default: `trading_trades`). */
  tradesCollection?: string;
  /** Collection name for orders (default: `trading_orders`). */
  ordersCollection?: string;
}

export class PersistenceWorker {
  private client: MongoClient | null = null;
  private db: Db | null = null;
  private trades: Collection<WireTrade & { firstSeenAt: number }> | null = null;
  private orders: Collection<WireOrder & { _id: string }> | null = null;
  private pendingTrades: Trade[] = [];
  private pendingOrders: Map<string, Order> = new Map();
  private timer: ReturnType<typeof setInterval> | null = null;
  private flushing = false;

  constructor(private readonly cfg: PersistenceConfig) {}

  /** Subscribe to engine events + start the interval. */
  async start(engine: TradingEngine): Promise<void> {
    try {
      this.client = new MongoClient(this.cfg.uri, {
        serverSelectionTimeoutMS: 5000,
      });
      await this.client.connect();
      this.db = this.client.db(this.cfg.dbName ?? DB_NAME_DEFAULT);
      this.trades = this.db.collection(
        this.cfg.tradesCollection ?? 'trading_trades',
      );
      this.orders = this.db.collection(
        this.cfg.ordersCollection ?? 'trading_orders',
      );

      // Indexes — idempotent (createIndex is a no-op if it already exists).
      await this.trades.createIndex(
        { id: 1 } as IndexSpecification,
        { unique: true },
      );
      await this.trades.createIndex({ symbol: 1, createdAt: -1 } as IndexSpecification);
      await this.orders.createIndex({ userId: 1, updatedAt: -1 } as IndexSpecification);
      await this.orders.createIndex({ status: 1, updatedAt: -1 } as IndexSpecification);

      // eslint-disable-next-line no-console
      console.log(
        `[persistence] connected to ${this.db.databaseName}; flushing every ${(this.cfg.intervalMs ?? DEFAULT_INTERVAL_MS) / 60000}m`,
      );
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('[persistence] connection failed — worker disabled', err);
      return;
    }

    engine.on((event) => this.absorb(event));

    // Flush on an interval. Also flush once on SIGTERM / SIGINT so
    // we don't lose the last partial hour on a graceful shutdown.
    this.timer = setInterval(
      () => void this.flush(),
      this.cfg.intervalMs ?? DEFAULT_INTERVAL_MS,
    );
    process.once('SIGTERM', () => void this.stop());
    process.once('SIGINT', () => void this.stop());
  }

  private absorb(event: EngineEvent): void {
    switch (event.type) {
      case 'TRADE':
        this.pendingTrades.push(event.trade);
        break;
      case 'ORDER_ACCEPTED':
      case 'ORDER_REJECTED':
      case 'ORDER_UPDATED':
      case 'ORDER_CANCELLED':
        this.pendingOrders.set(event.order.id, event.order);
        break;
    }
  }

  async flush(): Promise<void> {
    if (this.flushing) return;
    if (!this.trades || !this.orders) return;
    if (this.pendingTrades.length === 0 && this.pendingOrders.size === 0) {
      return;
    }
    this.flushing = true;

    const tradesBatch = this.pendingTrades;
    const ordersBatch = Array.from(this.pendingOrders.values());
    this.pendingTrades = [];
    this.pendingOrders = new Map();

    try {
      if (tradesBatch.length > 0) {
        const docs = tradesBatch.map((t) => ({
          ...serializeTrade(t),
          firstSeenAt: Date.now(),
        }));
        // `ordered: false` keeps going on duplicate-key errors — we
        // treat trade.id as stable + unique, so re-inserts are
        // normal on restart.
        try {
          await this.trades.insertMany(docs, { ordered: false });
        } catch (err) {
          if (!isDuplicateKeyError(err)) throw err;
        }
      }

      if (ordersBatch.length > 0) {
        const ops = ordersBatch.map((o) => {
          const doc = serializeOrder(o);
          return {
            updateOne: {
              filter: { _id: doc.id },
              update: { $set: { ...doc, _id: doc.id } },
              upsert: true,
            },
          } as const;
        });
        await this.orders.bulkWrite(ops);
      }

      // eslint-disable-next-line no-console
      console.log(
        `[persistence] flushed ${tradesBatch.length} trades + ${ordersBatch.length} order updates`,
      );
    } catch (err) {
      // Put the failed batch back at the front so we retry next tick.
      this.pendingTrades = [...tradesBatch, ...this.pendingTrades];
      for (const o of ordersBatch) {
        if (!this.pendingOrders.has(o.id)) this.pendingOrders.set(o.id, o);
      }
      // eslint-disable-next-line no-console
      console.error('[persistence] flush failed — will retry', err);
    } finally {
      this.flushing = false;
    }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    try {
      await this.flush();
    } catch {
      // last-ditch flush; swallow
    }
    try {
      await this.client?.close();
    } catch {
      // noop
    }
  }
}

function isDuplicateKeyError(err: unknown): boolean {
  return (
    !!err &&
    typeof err === 'object' &&
    'code' in err &&
    (err as { code?: number }).code === 11000
  );
}
