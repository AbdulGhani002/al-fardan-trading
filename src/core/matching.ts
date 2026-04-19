/**
 * Matching engine — pure logic that decides what fills what.
 *
 * The engine's only job here is, given an incoming order and the
 * current book, to:
 *   1. Walk the opposite side's resting orders in price-time priority.
 *   2. Check whether each resting order is eligible (price crossing,
 *      not self-trade, etc.).
 *   3. Emit trades for each match, consuming quantity from both sides.
 *   4. Apply the order's time-in-force policy to any unfilled remainder
 *      (rest it / cancel it / reject it).
 *
 * Everything is deterministic and self-contained — given the same
 * (book, order, policy) input we produce the same (book, trades, order)
 * output. Makes replay + audit + testing straightforward.
 */

import Decimal from 'decimal.js';
import { ulid } from 'ulid';
import { OrderBook } from './orderbook.js';
import type {
  Order,
  MatchResult,
  Trade,
  SelfTradePolicy,
  Side,
} from './types.js';


/** Tiny helper — checks if the TAKER order's price crosses the MAKER's. */
function crosses(takerSide: Side, takerPrice: Decimal | null, makerPrice: Decimal): boolean {
  if (takerPrice === null) return true; // MARKET takers always cross
  return takerSide === 'BUY'
    ? takerPrice.greaterThanOrEqualTo(makerPrice)
    : takerPrice.lessThanOrEqualTo(makerPrice);
}


function now(): number {
  return Date.now();
}


/** Sum the potentially-matchable quantity against the opposite side
 * up to the taker's limit price (if any). Used for FOK preflight. */
function available(book: OrderBook, taker: Order): Decimal {
  let total = new Decimal(0);
  const need = taker.quantity.minus(taker.filled);
  for (const { node } of book.iterateForMatching(taker.side)) {
    const maker = node.order;
    if (!crosses(taker.side, taker.price, maker.price!)) break;
    if (taker.userId === maker.userId) continue;   // skip self for FOK feasibility
    const makerRem = maker.quantity.minus(maker.filled);
    total = total.plus(makerRem);
    if (total.greaterThanOrEqualTo(need)) return total;
  }
  return total;
}


/**
 * Submit `taker` against `book`. Mutates book in place; returns the
 * final state of the taker + any trades produced + any maker orders
 * that changed state.
 *
 * Note: the caller is responsible for ensuring taker.id is fresh and
 * taker.filled === 0 + taker.status === 'OPEN' at entry.
 */
export function submit(
  book: OrderBook,
  taker: Order,
  stpPolicy: SelfTradePolicy,
): MatchResult {
  // ─── Basic validation ───────────────────────────────────────────
  if (taker.quantity.lessThanOrEqualTo(0)) {
    return {
      order: rejected(taker, 'quantity must be > 0'),
      trades: [],
      modifiedMakerOrders: [],
    };
  }
  if (taker.type === 'LIMIT' && (taker.price === null || taker.price.lessThanOrEqualTo(0))) {
    return {
      order: rejected(taker, 'LIMIT orders require a positive price'),
      trades: [],
      modifiedMakerOrders: [],
    };
  }
  if (taker.type === 'MARKET' && taker.price !== null) {
    // Defensively normalise — we IGNORE any supplied price on a market
    // order to prevent accidental limit behaviour.
    taker = { ...taker, price: null };
  }

  // ─── FOK preflight — reject if we can't fully fill right now ───
  if (taker.tif === 'FOK') {
    const canFill = available(book, taker);
    if (canFill.lessThan(taker.quantity)) {
      return {
        order: rejected(taker, 'FOK: insufficient liquidity to fully fill'),
        trades: [],
        modifiedMakerOrders: [],
      };
    }
  }

  // ─── Matching loop ──────────────────────────────────────────────
  const trades: Trade[] = [];
  const modifiedMakers: Order[] = [];
  let currentTaker: Order = { ...taker, status: 'OPEN' };

  for (const { node } of book.iterateForMatching(currentTaker.side)) {
    if (currentTaker.filled.greaterThanOrEqualTo(currentTaker.quantity)) break;

    const maker = node.order;
    if (!crosses(currentTaker.side, currentTaker.price, maker.price!)) {
      // No further resting order on this side can cross — done.
      break;
    }

    // ─── Self-trade prevention ────────────────────────────────────
    if (currentTaker.userId === maker.userId) {
      if (stpPolicy === 'REJECT_TAKER') {
        return {
          order: rejected(currentTaker, 'self-trade would occur; rejected'),
          trades,
          modifiedMakerOrders: modifiedMakers,
        };
      }
      if (stpPolicy === 'CANCEL_MAKER') {
        const cancelled: Order = {
          ...maker,
          status: 'CANCELLED',
          reason: 'self-trade prevention: cancelled maker',
          updatedAt: now(),
        };
        book.remove(maker.id);
        modifiedMakers.push(cancelled);
        continue;
      }
      // DECREMENT: consume the overlap from BOTH without emitting a trade.
      const takerRem = currentTaker.quantity.minus(currentTaker.filled);
      const makerRem = maker.quantity.minus(maker.filled);
      const dec = Decimal.min(takerRem, makerRem);
      currentTaker = { ...currentTaker, filled: currentTaker.filled.plus(dec), updatedAt: now() };
      const newMakerFilled = maker.filled.plus(dec);
      if (newMakerFilled.greaterThanOrEqualTo(maker.quantity)) {
        const finished: Order = {
          ...maker, filled: newMakerFilled, status: 'FILLED',
          reason: 'self-trade prevention: decremented', updatedAt: now(),
        };
        book.remove(maker.id);
        modifiedMakers.push(finished);
      } else {
        const partial: Order = {
          ...maker, filled: newMakerFilled, status: 'PARTIALLY_FILLED', updatedAt: now(),
        };
        book.updateRestingOrder(partial);
        modifiedMakers.push(partial);
      }
      continue;
    }

    // ─── Produce a trade ───────────────────────────────────────────
    const takerRem = currentTaker.quantity.minus(currentTaker.filled);
    const makerRem = maker.quantity.minus(maker.filled);
    const matchQty = Decimal.min(takerRem, makerRem);
    const trade: Trade = {
      id: ulid(),
      symbol: currentTaker.symbol,
      price: maker.price!,
      quantity: matchQty,
      makerOrderId: maker.id,
      makerUserId: maker.userId,
      takerOrderId: currentTaker.id,
      takerUserId: currentTaker.userId,
      takerSide: currentTaker.side,
      createdAt: now(),
    };
    trades.push(trade);

    // Update taker state
    currentTaker = {
      ...currentTaker,
      filled: currentTaker.filled.plus(matchQty),
      updatedAt: trade.createdAt,
    };

    // Update maker state
    const newMakerFilled = maker.filled.plus(matchQty);
    if (newMakerFilled.greaterThanOrEqualTo(maker.quantity)) {
      const filled: Order = {
        ...maker,
        filled: newMakerFilled,
        status: 'FILLED',
        updatedAt: trade.createdAt,
      };
      book.remove(maker.id);
      modifiedMakers.push(filled);
    } else {
      const partial: Order = {
        ...maker,
        filled: newMakerFilled,
        status: 'PARTIALLY_FILLED',
        updatedAt: trade.createdAt,
      };
      book.updateRestingOrder(partial);
      modifiedMakers.push(partial);
    }
  }

  // ─── Decide what to do with the taker's unfilled remainder ─────
  const fullyFilled = currentTaker.filled.greaterThanOrEqualTo(currentTaker.quantity);
  if (fullyFilled) {
    const finalised: Order = { ...currentTaker, status: 'FILLED', updatedAt: now() };
    return { order: finalised, trades, modifiedMakerOrders: modifiedMakers };
  }

  // Not fully filled:
  if (currentTaker.type === 'MARKET') {
    // Market order with no more liquidity → cancel remainder
    const cancelled: Order = {
      ...currentTaker,
      status: currentTaker.filled.greaterThan(0) ? 'PARTIALLY_FILLED' : 'CANCELLED',
      reason: 'MARKET: insufficient liquidity for full fill',
      updatedAt: now(),
    };
    return { order: cancelled, trades, modifiedMakerOrders: modifiedMakers };
  }

  if (currentTaker.tif === 'IOC') {
    const cancelled: Order = {
      ...currentTaker,
      status: currentTaker.filled.greaterThan(0) ? 'PARTIALLY_FILLED' : 'CANCELLED',
      reason: 'IOC: remainder cancelled',
      updatedAt: now(),
    };
    return { order: cancelled, trades, modifiedMakerOrders: modifiedMakers };
  }

  // GTC LIMIT — rest the remainder on the book
  const resting: Order = {
    ...currentTaker,
    status: currentTaker.filled.greaterThan(0) ? 'PARTIALLY_FILLED' : 'OPEN',
    updatedAt: now(),
  };
  book.addResting(resting);
  return { order: resting, trades, modifiedMakerOrders: modifiedMakers };
}


function rejected(order: Order, reason: string): Order {
  return { ...order, status: 'REJECTED', reason, updatedAt: now() };
}
