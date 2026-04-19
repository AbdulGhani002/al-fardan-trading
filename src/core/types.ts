/**
 * Core domain types for the Al-Fardan trading engine.
 *
 * Money + quantities are ALWAYS `Decimal` — never a JS number. Binary
 * floats lose precision on simple fractions (0.1 + 0.2 !== 0.3), which
 * is a disqualifying bug when you're matching orders for a custodian.
 * decimal.js gives us exact arithmetic at the cost of a small wrapper
 * object — worth every cycle in a financial system.
 *
 * Every field below is immutable from the outside — the engine reads
 * these, composes updates, and emits new objects. No mutation in place;
 * it makes the append-only journal trivial to implement later.
 */

import type Decimal from 'decimal.js';

export type Side = 'BUY' | 'SELL';

export type OrderType = 'LIMIT' | 'MARKET';

/**
 * Time-in-force: the lifecycle policy for an order that isn't
 * immediately fully filled.
 *   GTC — Good-Till-Cancelled. Rests on the book until cancelled or
 *         fully filled. The default for LIMIT.
 *   IOC — Immediate-Or-Cancel. Any unfilled portion is cancelled
 *         instead of resting. Used for "take what you can now".
 *   FOK — Fill-Or-Kill. If the order cannot be FULLY filled
 *         immediately, cancel the whole thing. Used when partial
 *         fills are worse than no fill (e.g. hedging).
 */
export type TimeInForce = 'GTC' | 'IOC' | 'FOK';

export type OrderStatus =
  | 'OPEN'              // accepted, resting on the book (possibly partially filled)
  | 'PARTIALLY_FILLED'  // some fills, still resting
  | 'FILLED'            // fully filled, removed from book
  | 'CANCELLED'         // user or system cancellation
  | 'REJECTED';         // never made it onto the book (validation, FOK fail, etc.)

/**
 * An order the user wants the engine to consider. All fields are
 * required; the caller must have already assigned an `id` (ULID
 * strongly recommended for monotonic ordering + external referencability).
 */
export interface Order {
  readonly id: string;
  readonly userId: string;
  readonly symbol: string;         // e.g. "BTC-USD"
  readonly side: Side;
  readonly type: OrderType;
  readonly tif: TimeInForce;
  /**
   * LIMIT: required price to match at-or-better.
   * MARKET: must be `null` (we ignore any supplied value).
   * Always in quote-asset units per base-asset unit.
   */
  readonly price: Decimal | null;
  /** Quantity in base-asset units. Always > 0. */
  readonly quantity: Decimal;
  /** Cumulative filled quantity. Starts at 0. */
  readonly filled: Decimal;
  readonly status: OrderStatus;
  readonly createdAt: number;      // ms since epoch
  readonly updatedAt: number;
  /** Reason string for REJECTED / CANCELLED orders — empty otherwise. */
  readonly reason: string;
}

/**
 * A matched trade between a maker (the resting order) and taker (the
 * incoming order). One submit() call can produce zero, one, or many
 * trades.
 */
export interface Trade {
  readonly id: string;
  readonly symbol: string;
  readonly price: Decimal;           // the maker's resting price
  readonly quantity: Decimal;        // matched amount (always > 0)
  readonly makerOrderId: string;
  readonly makerUserId: string;
  readonly takerOrderId: string;
  readonly takerUserId: string;
  /** Which side the TAKER was on — useful for clients rendering the
   * tape (red = taker sell, green = taker buy). */
  readonly takerSide: Side;
  readonly createdAt: number;
}

/**
 * What a submit() call returns. A well-formed result is append-only
 * truth: the engine guarantees these trades happened and any changed
 * orders reflect the post-match state. Persist them in this order.
 */
export interface MatchResult {
  readonly order: Order;            // latest state of the incoming order
  readonly trades: readonly Trade[];
  /** Orders that were UPDATED in place on the book (fills or fully-
   * filled removals). Useful for persistence + live-feed broadcast. */
  readonly modifiedMakerOrders: readonly Order[];
}

/**
 * Book snapshot — top-of-book levels on each side. Used by the API's
 * `/book/:symbol` endpoint and tests.
 */
export interface Level {
  readonly price: Decimal;
  readonly quantity: Decimal;    // total resting quantity at this price
  readonly orderCount: number;
}

export interface BookSnapshot {
  readonly symbol: string;
  readonly bids: readonly Level[];   // descending by price (best first)
  readonly asks: readonly Level[];   // ascending  by price (best first)
  readonly sequence: number;          // monotonic, increments on every change
}

/**
 * Event emitted by the engine during submit()/cancel(). Consumers
 * persist them + broadcast over WS. The engine itself stays
 * stateless wrt subscribers.
 */
export type EngineEvent =
  | { type: 'ORDER_ACCEPTED'; order: Order }
  | { type: 'ORDER_REJECTED'; order: Order }
  | { type: 'TRADE'; trade: Trade }
  | { type: 'ORDER_UPDATED'; order: Order }
  | { type: 'ORDER_CANCELLED'; order: Order };

/**
 * Self-trade prevention (STP) policy. When a taker order would match
 * one of the SAME user's resting orders:
 *   REJECT_TAKER — reject the incoming taker order entirely
 *   CANCEL_MAKER — cancel the resting maker order; the taker moves on
 *                  to match further down the book
 *   DECREMENT    — reduce both by the matched quantity without emitting
 *                  a trade (effectively netting them out)
 * REJECT_TAKER is the safest default for an institutional venue.
 */
export type SelfTradePolicy = 'REJECT_TAKER' | 'CANCEL_MAKER' | 'DECREMENT';
