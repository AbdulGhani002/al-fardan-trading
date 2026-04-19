/**
 * Public-facing trading engine API.
 *
 * Thin TypeScript wrapper around the Rust core (exposed via NAPI).
 * The Rust engine is the source of truth — all matching, FIFO, STP,
 * and TIF logic lives there. This wrapper exists to:
 *
 *   1. Convert `Decimal` (decimal.js) <-> `string` across the FFI
 *      boundary. Strings preserve exact precision between the two
 *      decimal libraries.
 *   2. Maintain the same public TS types (Order.price as Decimal|null,
 *      etc.) the rest of the codebase + tests expect.
 *   3. Layer an event emitter on top so downstream concerns
 *      (persistence, websocket broadcast) can subscribe to
 *      ACCEPTED/REJECTED/TRADE/UPDATED/CANCELLED streams.
 *
 * Thread-safety note: single-threaded. Wrap callers that multiplex
 * across threads with a queue / actor.
 */

import Decimal from 'decimal.js';
import type {
  BookSnapshot,
  EngineEvent,
  Level,
  MatchResult,
  Order,
  OrderStatus,
  OrderType,
  SelfTradePolicy,
  Side,
  TimeInForce,
  Trade,
} from './types.js';
import {
  NativeTradingEngineCtor,
  type NativeTradingEngine,
  type NativeOrder,
  type NativeTrade,
  type NativeLevel,
  type NativeBookSnapshot,
  type NativeMatchResult,
  type NativeSubmitParams,
  type NativeEngineOptions,
} from './native.js';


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
  private readonly native: NativeTradingEngine;
  private readonly listeners = new Set<Listener>();

  constructor(opts: { stpPolicy?: SelfTradePolicy } = {}) {
    // napi-rs string_enum values ARE the strings at runtime, but TS
    // types them as a distinct `const enum`. Cast through `unknown` —
    // safe because the wire representation is identical.
    const nativeOpts = {
      stpPolicy: opts.stpPolicy ?? 'REJECT_TAKER',
    } as unknown as NativeEngineOptions;
    this.native = new NativeTradingEngineCtor(nativeOpts);
  }

  // ─── Public API ────────────────────────────────────────────────

  /** Submit a new order. Matches, produces trades, and persists the
   * remainder on the book if applicable. */
  submit(params: SubmitParams): MatchResult {
    // Use `.toFixed()` instead of `.toString()`: decimal.js switches
    // to scientific notation ("1e-8") below `toExpNeg` (-7 default),
    // which rust_decimal's parser rejects. Fixed notation keeps the
    // FFI input unambiguous at all magnitudes.
    const nativeParams = {
      userId: params.userId,
      symbol: params.symbol,
      side: params.side,
      type: params.type,
      tif: params.tif,
      quantity: params.quantity.toFixed(),
      ...(params.price != null && { price: params.price.toFixed() }),
      ...(params.orderId != null && { orderId: params.orderId }),
    } as unknown as NativeSubmitParams;

    let nativeResult: NativeMatchResult;
    try {
      nativeResult = this.native.submit(nativeParams);
    } catch (err) {
      // Native validation errors land here — surface them as a
      // REJECTED order so callers don't need to distinguish
      // "threw" vs "rejected" paths.
      const message = err instanceof Error ? err.message : String(err);
      const rejected: Order = {
        id: params.orderId ?? '',
        userId: params.userId,
        symbol: params.symbol,
        side: params.side,
        type: params.type,
        tif: params.tif,
        price: params.price ?? null,
        quantity: params.quantity,
        filled: new Decimal(0),
        status: 'REJECTED',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        reason: message,
      };
      const result: MatchResult = {
        order: rejected,
        trades: [],
        modifiedMakerOrders: [],
      };
      this.emitMatchResult(result);
      return result;
    }

    const result = decodeMatchResult(nativeResult);
    this.emitMatchResult(result);
    return result;
  }

  /** Cancel a resting order by id + symbol. Returns the cancelled
   * order on success, or null if not found. */
  cancel(symbol: string, orderId: string, reason: string = 'user cancelled'): Order | null {
    const raw = this.native.cancel(symbol, orderId, reason);
    if (!raw) return null;
    const cancelled = decodeOrder(raw);
    this.emit({ type: 'ORDER_CANCELLED', order: cancelled });
    return cancelled;
  }

  /** Top-of-book snapshot for rendering the UI / WS broadcast. */
  snapshot(symbol: string, depth = 20): BookSnapshot | null {
    const raw = this.native.snapshot(symbol, depth);
    if (!raw) return null;
    return decodeSnapshot(raw);
  }

  /** Fetch a resting order by id — null if not on the book. */
  getOrder(symbol: string, orderId: string): Order | null {
    const raw = this.native.getOrder(symbol, orderId);
    return raw ? decodeOrder(raw) : null;
  }

  /** Symbols with at least one book, useful for admin introspection. */
  listSymbols(): string[] {
    return this.native.listSymbols();
  }

  /** Total resting orders across all symbols. */
  totalRestingOrders(): number {
    return this.native.totalRestingOrders();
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
}


// ─── Native <-> TS conversions ────────────────────────────────────

function decodeOrder(o: NativeOrder): Order {
  return {
    id: o.id,
    userId: o.userId,
    symbol: o.symbol,
    side: o.side as Side,
    type: o.type as OrderType,
    tif: o.tif as TimeInForce,
    price: o.price != null ? new Decimal(o.price) : null,
    quantity: new Decimal(o.quantity),
    filled: new Decimal(o.filled),
    status: o.status as OrderStatus,
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
    reason: o.reason,
  };
}

function decodeTrade(t: NativeTrade): Trade {
  return {
    id: t.id,
    symbol: t.symbol,
    price: new Decimal(t.price),
    quantity: new Decimal(t.quantity),
    makerOrderId: t.makerOrderId,
    makerUserId: t.makerUserId,
    takerOrderId: t.takerOrderId,
    takerUserId: t.takerUserId,
    takerSide: t.takerSide as Side,
    createdAt: t.createdAt,
  };
}

function decodeLevel(l: NativeLevel): Level {
  return {
    price: new Decimal(l.price),
    quantity: new Decimal(l.quantity),
    orderCount: l.orderCount,
  };
}

function decodeSnapshot(s: NativeBookSnapshot): BookSnapshot {
  return {
    symbol: s.symbol,
    bids: s.bids.map(decodeLevel),
    asks: s.asks.map(decodeLevel),
    sequence: s.sequence,
  };
}

function decodeMatchResult(r: NativeMatchResult): MatchResult {
  return {
    order: decodeOrder(r.order),
    trades: r.trades.map(decodeTrade),
    modifiedMakerOrders: r.modifiedMakerOrders.map(decodeOrder),
  };
}
