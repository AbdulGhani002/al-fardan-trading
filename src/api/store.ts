/**
 * In-memory observability store.
 *
 * The engine itself is stateless outside of the order books — no
 * trade history, no per-user order index. That's deliberate: the
 * core stays hot-path lean, and durability is the persistence
 * layer's job (Phase 2 roadmap).
 *
 * This store subscribes to engine events and keeps cheap caches so
 * the REST endpoints can answer common queries without the engine
 * having to enumerate books:
 *
 *   • `recentTrades(symbol, limit)` — ring buffer of the last N
 *     trades per symbol (for the "trade tape" endpoint).
 *   • `ordersForUser(userId)` — every order we've seen attributed
 *     to this user (including settled/cancelled), with the
 *     latest-known state. Useful for "my orders" screens.
 *
 * Bounded memory — we cap each per-symbol tape at 500 trades and
 * evict terminal orders (FILLED/CANCELLED/REJECTED) older than an
 * hour. When persistence lands, this store becomes an index over
 * the journal.
 */

import type { Order, Trade, EngineEvent } from '../core/types.js';
import type { WireOrder, WireTrade } from './serialize.js';
import { serializeOrder, serializeTrade } from './serialize.js';

const TRADES_PER_SYMBOL = 500;
const TERMINAL_RETENTION_MS = 60 * 60 * 1000; // 1h

export class ObservabilityStore {
  /** symbol -> newest-first ring buffer */
  private readonly trades = new Map<string, Trade[]>();
  /** orderId -> latest Order state (any status) */
  private readonly ordersById = new Map<string, Order>();
  /** userId -> Set<orderId> */
  private readonly userOrders = new Map<string, Set<string>>();

  absorb(event: EngineEvent): void {
    switch (event.type) {
      case 'ORDER_ACCEPTED':
      case 'ORDER_UPDATED':
      case 'ORDER_CANCELLED':
      case 'ORDER_REJECTED':
        this.upsertOrder(event.order);
        break;
      case 'TRADE':
        this.pushTrade(event.trade);
        break;
    }
    this.sweep();
  }

  private upsertOrder(order: Order): void {
    this.ordersById.set(order.id, order);
    let set = this.userOrders.get(order.userId);
    if (!set) {
      set = new Set();
      this.userOrders.set(order.userId, set);
    }
    set.add(order.id);
  }

  private pushTrade(trade: Trade): void {
    let buf = this.trades.get(trade.symbol);
    if (!buf) {
      buf = [];
      this.trades.set(trade.symbol, buf);
    }
    buf.unshift(trade);
    if (buf.length > TRADES_PER_SYMBOL) buf.length = TRADES_PER_SYMBOL;
  }

  /** Drop terminal orders older than the retention window so we don't leak. */
  private lastSweepAt = 0;
  private sweep(): void {
    const now = Date.now();
    // Sweep at most once a minute — this is a hot path.
    if (now - this.lastSweepAt < 60_000) return;
    this.lastSweepAt = now;

    const cutoff = now - TERMINAL_RETENTION_MS;
    for (const [id, order] of this.ordersById) {
      const terminal =
        order.status === 'FILLED' ||
        order.status === 'CANCELLED' ||
        order.status === 'REJECTED';
      if (terminal && order.updatedAt < cutoff) {
        this.ordersById.delete(id);
        const set = this.userOrders.get(order.userId);
        if (set) {
          set.delete(id);
          if (set.size === 0) this.userOrders.delete(order.userId);
        }
      }
    }
  }

  // ─── Read paths ────────────────────────────────────────────────

  recentTrades(symbol: string, limit = 50): WireTrade[] {
    const buf = this.trades.get(symbol);
    if (!buf) return [];
    const cap = Math.max(1, Math.min(500, limit));
    return buf.slice(0, cap).map(serializeTrade);
  }

  ordersForUser(
    userId: string,
    opts: { status?: 'open' | 'terminal' | 'all'; limit?: number } = {},
  ): WireOrder[] {
    const set = this.userOrders.get(userId);
    if (!set) return [];
    const status = opts.status ?? 'all';
    const cap = Math.max(1, Math.min(500, opts.limit ?? 200));

    const matching: Order[] = [];
    for (const id of set) {
      const o = this.ordersById.get(id);
      if (!o) continue;
      const terminal =
        o.status === 'FILLED' ||
        o.status === 'CANCELLED' ||
        o.status === 'REJECTED';
      if (status === 'open' && terminal) continue;
      if (status === 'terminal' && !terminal) continue;
      matching.push(o);
    }
    matching.sort((a, b) => b.updatedAt - a.updatedAt);
    return matching.slice(0, cap).map(serializeOrder);
  }

  allOrders(opts: { status?: 'open' | 'terminal' | 'all'; limit?: number } = {}): WireOrder[] {
    const status = opts.status ?? 'all';
    const cap = Math.max(1, Math.min(1000, opts.limit ?? 200));
    const matching: Order[] = [];
    for (const o of this.ordersById.values()) {
      const terminal =
        o.status === 'FILLED' ||
        o.status === 'CANCELLED' ||
        o.status === 'REJECTED';
      if (status === 'open' && terminal) continue;
      if (status === 'terminal' && !terminal) continue;
      matching.push(o);
    }
    matching.sort((a, b) => b.updatedAt - a.updatedAt);
    return matching.slice(0, cap).map(serializeOrder);
  }

  stats() {
    let open = 0;
    let terminal = 0;
    for (const o of this.ordersById.values()) {
      if (
        o.status === 'FILLED' ||
        o.status === 'CANCELLED' ||
        o.status === 'REJECTED'
      ) {
        terminal++;
      } else {
        open++;
      }
    }
    let tradesTotal = 0;
    for (const buf of this.trades.values()) tradesTotal += buf.length;
    return {
      ordersTracked: this.ordersById.size,
      ordersOpen: open,
      ordersTerminal: terminal,
      usersSeen: this.userOrders.size,
      tradesBuffered: tradesTotal,
      symbolsWithTrades: this.trades.size,
    };
  }
}
