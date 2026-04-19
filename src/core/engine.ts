/**
 * Public-facing trading engine API.
 *
 * Holds one `OrderBook` per trading symbol and dispatches
 * submit/cancel/snapshot calls. Also exposes an event subscription
 * hook so downstream concerns (persistence, websocket broadcast,
 * metrics) can consume the stream without the engine having to know
 * about them.
 *
 * Thread-safety note: this engine is SINGLE-THREADED. Wrap callers
 * that multiplex across threads with a queue / actor.
 */

import Decimal from 'decimal.js';
import { ulid } from 'ulid';
import { OrderBook } from './orderbook.js';
import { submit as matchSubmit } from './matching.js';
import type {
  BookSnapshot,
  EngineEvent,
  MatchResult,
  Order,
  OrderType,
  SelfTradePolicy,
  Side,
  TimeInForce,
} from './types.js';


export interface SubmitParams {
  userId: string;
  symbol: string;
  side: Side;
  type: OrderType;
  tif: TimeInForce;
  /** Required for LIMIT; must be null/undefined for MARKET. */
  price?: Decimal | null;
  quantity: Decimal;
  /** Optional client-provided order id (e.g. ULID from the API gateway).
   * If omitted, the engine mints one. */
  orderId?: string;
}


type Listener = (event: EngineEvent) => void;


export class TradingEngine {
  private readonly books = new Map<string, OrderBook>();
  private readonly listeners = new Set<Listener>();
  private stpPolicy: SelfTradePolicy;

  constructor(opts: { stpPolicy?: SelfTradePolicy } = {}) {
    this.stpPolicy = opts.stpPolicy ?? 'REJECT_TAKER';
  }

  // ─── Public API ────────────────────────────────────────────────

  /** Submit a new order. Matches, produces trades, and persists the
   * remainder on the book if applicable. */
  submit(params: SubmitParams): MatchResult {
    const book = this.getOrCreateBook(params.symbol);
    const order = buildOrder(params);
    const result = matchSubmit(book, order, this.stpPolicy);
    this.emitMatchResult(result);
    return result;
  }

  /** Cancel a resting order by id + symbol. Returns the cancelled
   * order on success, or null if not found. */
  cancel(symbol: string, orderId: string, reason: string = 'user cancelled'): Order | null {
    const book = this.books.get(symbol);
    if (!book) return null;
    const existing = book.remove(orderId);
    if (!existing) return null;
    const cancelled: Order = {
      ...existing,
      status: 'CANCELLED',
      reason,
      updatedAt: Date.now(),
    };
    this.emit({ type: 'ORDER_CANCELLED', order: cancelled });
    return cancelled;
  }

  /** Top-of-book snapshot for rendering the UI / WS broadcast. */
  snapshot(symbol: string, depth = 20): BookSnapshot | null {
    const book = this.books.get(symbol);
    if (!book) return null;
    return book.snapshot(depth);
  }

  /** Fetch a resting order by id — null if not on the book. */
  getOrder(symbol: string, orderId: string): Order | null {
    return this.books.get(symbol)?.get(orderId) ?? null;
  }

  /** Symbols with at least one book, useful for admin introspection. */
  listSymbols(): string[] {
    return [...this.books.keys()];
  }

  /** Total resting orders across all symbols. */
  totalRestingOrders(): number {
    let sum = 0;
    for (const book of this.books.values()) sum += book.totalOrders();
    return sum;
  }

  // ─── Event subscription ────────────────────────────────────────

  on(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: EngineEvent): void {
    for (const l of this.listeners) {
      try {
        l(event);
      } catch {
        // Never let a bad listener take down the engine — drop its error.
        // The caller is responsible for logging inside their own handler.
      }
    }
  }

  private emitMatchResult(result: MatchResult): void {
    if (result.order.status === 'REJECTED') {
      this.emit({ type: 'ORDER_REJECTED', order: result.order });
      return;
    }
    this.emit({ type: 'ORDER_ACCEPTED', order: result.order });
    for (const trade of result.trades) {
      this.emit({ type: 'TRADE', trade });
    }
    for (const mk of result.modifiedMakerOrders) {
      this.emit({ type: 'ORDER_UPDATED', order: mk });
    }
    this.emit({ type: 'ORDER_UPDATED', order: result.order });
  }

  // ─── Internal helpers ──────────────────────────────────────────

  private getOrCreateBook(symbol: string): OrderBook {
    let book = this.books.get(symbol);
    if (!book) {
      book = new OrderBook(symbol);
      this.books.set(symbol, book);
    }
    return book;
  }
}


function buildOrder(params: SubmitParams): Order {
  const nowMs = Date.now();
  return {
    id: params.orderId ?? ulid(),
    userId: params.userId,
    symbol: params.symbol,
    side: params.side,
    type: params.type,
    tif: params.tif,
    price: params.type === 'MARKET' ? null : (params.price ?? null),
    quantity: params.quantity,
    filled: new Decimal(0),
    status: 'OPEN',
    createdAt: nowMs,
    updatedAt: nowMs,
    reason: '',
  };
}
