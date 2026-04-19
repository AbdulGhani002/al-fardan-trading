/**
 * Price-time-priority order book.
 *
 * Data structure:
 *   - One `PriceLevel` per unique price, each holding a FIFO queue of
 *     resting orders at that price.
 *   - Two sorted arrays of PriceLevels: `bids` (descending price) and
 *     `asks` (ascending price) — so the best-price level is always
 *     at index 0.
 *   - A flat `idIndex` Map<orderId, { level, node }> for O(1) cancel.
 *
 * Why arrays instead of a proper RB-tree / skip list?
 *   Symbol-per-engine sharding means each book typically has at most
 *   a few hundred price levels at a time. Insertion is O(log n) via
 *   binary search and O(n) shift; at our volumes this is faster in
 *   practice than any self-balancing tree due to cache locality.
 *   When/if we need to scale beyond ~10k levels we swap this for a
 *   skip list behind the same interface.
 *
 * Everything in here is SINGLE-THREADED and NOT reentrant. The matching
 * engine that wraps it serialises all mutations; do not call these
 * methods concurrently.
 */

import Decimal from 'decimal.js';
import type { Order, Side, Level, BookSnapshot } from './types.js';

/**
 * A doubly-linked-list node holding a single order. We use our own
 * linked list (rather than an array queue) so cancelling an order in
 * the middle of its price-level is O(1) — splice the node out and go.
 */
interface OrderNode {
  order: Order;
  prev: OrderNode | null;
  next: OrderNode | null;
}

/**
 * Orders at a single price, in arrival order. Head is the oldest
 * (first to match), tail is the newest. totalQuantity is maintained
 * incrementally to avoid walking the list on every snapshot.
 */
class PriceLevel {
  public price: Decimal;
  public head: OrderNode | null = null;
  public tail: OrderNode | null = null;
  public count = 0;
  public totalQuantity: Decimal = new Decimal(0);

  constructor(price: Decimal) {
    this.price = price;
  }

  /** Remaining quantity on an order (stored, not recomputed). */
  private remaining(order: Order): Decimal {
    return order.quantity.minus(order.filled);
  }

  /** Append an order to the back of the FIFO queue. */
  push(order: Order): OrderNode {
    const node: OrderNode = { order, prev: this.tail, next: null };
    if (this.tail) {
      this.tail.next = node;
    } else {
      this.head = node;
    }
    this.tail = node;
    this.count++;
    this.totalQuantity = this.totalQuantity.plus(this.remaining(order));
    return node;
  }

  /** Remove a node from the list. O(1). */
  remove(node: OrderNode): void {
    if (node.prev) node.prev.next = node.next;
    else this.head = node.next;
    if (node.next) node.next.prev = node.prev;
    else this.tail = node.prev;
    this.count--;
    this.totalQuantity = this.totalQuantity.minus(this.remaining(node.order));
    node.prev = null;
    node.next = null;
  }

  /**
   * Replace a node's order in place (after a partial fill). Updates
   * totalQuantity using the DELTA rather than recomputing from the
   * whole list.
   */
  updateOrder(node: OrderNode, newOrder: Order): void {
    const before = this.remaining(node.order);
    const after = this.remaining(newOrder);
    this.totalQuantity = this.totalQuantity.plus(after).minus(before);
    node.order = newOrder;
  }

  isEmpty(): boolean {
    return this.head === null;
  }
}

export class OrderBook {
  public readonly symbol: string;
  private readonly bids: PriceLevel[] = [];   // sorted descending
  private readonly asks: PriceLevel[] = [];   // sorted ascending
  private readonly idIndex = new Map<string, { side: Side; level: PriceLevel; node: OrderNode }>();
  private seq = 0;

  constructor(symbol: string) {
    this.symbol = symbol;
  }

  /** Monotonic sequence number; bumps on every mutation. */
  sequence(): number {
    return this.seq;
  }

  private bumpSeq(): void {
    this.seq++;
  }

  /**
   * Binary-search insertion index for a new price-level. For bids we
   * keep descending order; for asks ascending.
   */
  private findInsertIndex(levels: PriceLevel[], price: Decimal, ascending: boolean): number {
    let lo = 0;
    let hi = levels.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const cmp = levels[mid]!.price.comparedTo(price);
      // For ascending (asks): go right if current < target
      // For descending (bids): go right if current > target
      const goRight = ascending ? cmp < 0 : cmp > 0;
      if (goRight) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private levelsFor(side: Side): PriceLevel[] {
    return side === 'BUY' ? this.bids : this.asks;
  }

  /**
   * Insert a resting LIMIT order onto the book. The engine decides
   * whether to call this — typically only after exhausting matching.
   *
   * Throws if an order with the same id already exists on the book.
   */
  addResting(order: Order): void {
    if (this.idIndex.has(order.id)) {
      throw new Error(`OrderBook.addResting: duplicate order id ${order.id}`);
    }
    if (order.price === null) {
      throw new Error('OrderBook.addResting: resting orders require a price');
    }
    const levels = this.levelsFor(order.side);
    const ascending = order.side === 'SELL';
    const insertIdx = this.findInsertIndex(levels, order.price, ascending);
    let level = levels[insertIdx];
    if (!level || !level.price.equals(order.price)) {
      level = new PriceLevel(order.price);
      levels.splice(insertIdx, 0, level);
    }
    const node = level.push(order);
    this.idIndex.set(order.id, { side: order.side, level, node });
    this.bumpSeq();
  }

  /** Called by the matching engine when a maker order partially fills. */
  updateRestingOrder(newOrder: Order): void {
    const ref = this.idIndex.get(newOrder.id);
    if (!ref) {
      throw new Error(`OrderBook.updateRestingOrder: unknown id ${newOrder.id}`);
    }
    ref.level.updateOrder(ref.node, newOrder);
    this.bumpSeq();
  }

  /** Fully remove an order from the book (fully filled or cancelled). */
  remove(orderId: string): Order | null {
    const ref = this.idIndex.get(orderId);
    if (!ref) return null;
    const { level, node } = ref;
    const removedOrder = node.order;
    level.remove(node);
    this.idIndex.delete(orderId);
    if (level.isEmpty()) {
      const levels = this.levelsFor(ref.side);
      const idx = levels.indexOf(level);
      if (idx >= 0) levels.splice(idx, 1);
    }
    this.bumpSeq();
    return removedOrder;
  }

  /** Lookup a resting order by id; null if not on the book. */
  get(orderId: string): Order | null {
    return this.idIndex.get(orderId)?.node.order ?? null;
  }

  /**
   * Best-priced PriceLevel on the given side, or null if that side
   * has no resting orders.
   */
  bestLevel(side: Side): PriceLevel | null {
    return this.levelsFor(side)[0] ?? null;
  }

  /** The oldest resting order at the best price on the given side. */
  bestOrder(side: Side): Order | null {
    const level = this.bestLevel(side);
    return level?.head?.order ?? null;
  }

  /**
   * Iterator over resting orders on the given side in priority
   * order (best price first, within a price FIFO). Useful for the
   * matching loop.
   */
  *iterateForMatching(takerSide: Side): Generator<{ level: PriceLevel; node: OrderNode }> {
    // A BUY taker matches against the SELL/ask side, and vice-versa.
    const oppositeSide: Side = takerSide === 'BUY' ? 'SELL' : 'BUY';
    const levels = this.levelsFor(oppositeSide);
    // We iterate by index to allow the engine to safely delete the
    // current price-level (via remove()) mid-loop.
    let levelIdx = 0;
    while (levelIdx < levels.length) {
      const level = levels[levelIdx]!;
      let node: OrderNode | null = level.head;
      while (node) {
        const next = node.next;
        yield { level, node };
        node = next;
      }
      // Advance ONLY if the level wasn't removed from underneath us.
      // If it's still at `levelIdx` it didn't move; otherwise the loop
      // already processed a fresh level at the same index.
      if (levels[levelIdx] === level) {
        levelIdx++;
      }
    }
  }

  /**
   * Emit top-N-per-side snapshot in the public shape consumed by the
   * API / live-feed.
   */
  snapshot(depth = 20): BookSnapshot {
    const bids: Level[] = this.bids.slice(0, depth).map((l) => ({
      price: l.price,
      quantity: l.totalQuantity,
      orderCount: l.count,
    }));
    const asks: Level[] = this.asks.slice(0, depth).map((l) => ({
      price: l.price,
      quantity: l.totalQuantity,
      orderCount: l.count,
    }));
    return { symbol: this.symbol, bids, asks, sequence: this.seq };
  }

  /** Diagnostic — total resting orders across both sides. */
  totalOrders(): number {
    return this.idIndex.size;
  }
}
