//! Price-time priority order book.
//!
//! Internal (pure-Rust) API — no napi annotations here. The public
//! NAPI wrappers live in `lib.rs`; they call these methods with owned
//! strings + known-valid decimals.
//!
//! Data structure:
//!   * `bids: BTreeMap<BidKey, PriceLevel>` — descending by price via
//!     the BidKey ordering wrapper.
//!   * `asks: BTreeMap<Decimal, PriceLevel>` — ascending by price (the
//!     natural Decimal ordering).
//!   * `id_index: HashMap<OrderId, (Side, Decimal)>` — O(1) cancel.
//!
//! Each `PriceLevel` is a `VecDeque<Order>` — back-inserts, front-pops.
//! That gives us O(1) FIFO queue behaviour while still allowing O(n)
//! mid-list removal when we (rarely) cancel an order out-of-order.
//! For the typical institutional volume the price-level list is short
//! enough that this is cheaper than a linked list + hashing.

use std::collections::{BTreeMap, HashMap, VecDeque};

use rust_decimal::Decimal;

use crate::types::{Order, OrderStatus, Side};

/// Ordering wrapper so we can store descending-priced bids in a
/// `BTreeMap` without needing `.rev()` in the hot path. We implement
/// `Ord` with the reverse sense of `Decimal`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct BidKey(pub Decimal);

impl PartialOrd for BidKey {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for BidKey {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        // Reverse: higher price is smaller-key → iterates best-first
        other.0.cmp(&self.0)
    }
}

/// One price level — a FIFO queue of orders at the same price.
#[derive(Debug)]
pub struct PriceLevel {
    pub price: Decimal,
    pub orders: VecDeque<Order>,
    /// Cached total remaining quantity — maintained incrementally by
    /// every mutation. Avoids walking the deque for snapshots.
    pub total_quantity: Decimal,
}

impl PriceLevel {
    pub fn new(price: Decimal) -> Self {
        Self {
            price,
            orders: VecDeque::new(),
            total_quantity: Decimal::ZERO,
        }
    }

    pub fn push(&mut self, order: Order, remaining: Decimal) {
        self.orders.push_back(order);
        self.total_quantity += remaining;
    }

    pub fn count(&self) -> u32 {
        self.orders.len() as u32
    }

    pub fn is_empty(&self) -> bool {
        self.orders.is_empty()
    }
}

/// The book itself. Single-threaded; caller wraps with a queue/mutex
/// if multiplexing across threads.
#[derive(Debug)]
pub struct OrderBook {
    pub symbol: String,
    pub bids: BTreeMap<BidKey, PriceLevel>,
    pub asks: BTreeMap<Decimal, PriceLevel>,
    /// (order side, price) tuple so we can find the right BTreeMap entry.
    pub id_index: HashMap<String, (Side, Decimal)>,
    pub sequence: u32,
}

impl OrderBook {
    pub fn new(symbol: String) -> Self {
        Self {
            symbol,
            bids: BTreeMap::new(),
            asks: BTreeMap::new(),
            id_index: HashMap::new(),
            sequence: 0,
        }
    }

    fn bump_seq(&mut self) {
        self.sequence = self.sequence.wrapping_add(1);
    }

    fn remaining(order: &Order) -> Decimal {
        let qty: Decimal = order.quantity.parse().unwrap_or(Decimal::ZERO);
        let filled: Decimal = order.filled.parse().unwrap_or(Decimal::ZERO);
        qty - filled
    }

    /// Insert a resting LIMIT order onto the book. Caller is
    /// responsible for ensuring `order.price` is Some.
    pub fn add_resting(&mut self, order: Order) -> Result<(), String> {
        let price_str = order
            .price
            .as_ref()
            .ok_or_else(|| "add_resting: resting orders require price".to_string())?;
        let price: Decimal = price_str
            .parse()
            .map_err(|e| format!("add_resting: invalid price {}: {}", price_str, e))?;

        if self.id_index.contains_key(&order.id) {
            return Err(format!("add_resting: duplicate order id {}", order.id));
        }

        let remaining = Self::remaining(&order);
        let side = order.side;
        self.id_index.insert(order.id.clone(), (side, price));

        match side {
            Side::BUY => {
                let level = self
                    .bids
                    .entry(BidKey(price))
                    .or_insert_with(|| PriceLevel::new(price));
                level.push(order, remaining);
            }
            Side::SELL => {
                let level = self
                    .asks
                    .entry(price)
                    .or_insert_with(|| PriceLevel::new(price));
                level.push(order, remaining);
            }
        }
        self.bump_seq();
        Ok(())
    }

    /// Update the resting maker order AT the front of its price-level
    /// (the one currently being matched). We use this from the matching
    /// loop when a partial fill happens. Assumes the caller has just
    /// pulled the maker via `peek_best_opposite()`.
    pub fn apply_front_update(&mut self, side_opposite_to_taker: Side, price: Decimal, updated: Order) {
        let new_remaining = Self::remaining(&updated);
        match side_opposite_to_taker {
            Side::BUY => {
                if let Some(level) = self.bids.get_mut(&BidKey(price)) {
                    if let Some(front) = level.orders.front_mut() {
                        let old_remaining =
                            Self::remaining(front);
                        *front = updated;
                        level.total_quantity = level.total_quantity + new_remaining - old_remaining;
                    }
                }
            }
            Side::SELL => {
                if let Some(level) = self.asks.get_mut(&price) {
                    if let Some(front) = level.orders.front_mut() {
                        let old_remaining =
                            Self::remaining(front);
                        *front = updated;
                        level.total_quantity = level.total_quantity + new_remaining - old_remaining;
                    }
                }
            }
        }
        self.bump_seq();
    }

    /// Pop the front maker order of the opposite side's best price
    /// level (it's been fully filled). Removes the level if it's now
    /// empty.
    pub fn pop_front_filled(&mut self, side_opposite_to_taker: Side, price: Decimal) {
        match side_opposite_to_taker {
            Side::BUY => {
                if let Some(level) = self.bids.get_mut(&BidKey(price)) {
                    if let Some(popped) = level.orders.pop_front() {
                        let rem = Self::remaining(&popped);
                        level.total_quantity -= rem;
                        self.id_index.remove(&popped.id);
                    }
                    if level.is_empty() {
                        self.bids.remove(&BidKey(price));
                    }
                }
            }
            Side::SELL => {
                if let Some(level) = self.asks.get_mut(&price) {
                    if let Some(popped) = level.orders.pop_front() {
                        let rem = Self::remaining(&popped);
                        level.total_quantity -= rem;
                        self.id_index.remove(&popped.id);
                    }
                    if level.is_empty() {
                        self.asks.remove(&price);
                    }
                }
            }
        }
        self.bump_seq();
    }

    /// Remove any order by id — used for cancel + for STP
    /// CANCEL_MAKER policy (cancel a resting same-user order mid-loop).
    /// Returns the removed order, or None if not found. The order
    /// may be anywhere in its price-level's queue — we scan linearly
    /// (price-level lengths are typically small).
    pub fn remove(&mut self, order_id: &str) -> Option<Order> {
        let (side, price) = self.id_index.remove(order_id)?;
        let order = match side {
            Side::BUY => self.remove_from_map_bids(price, order_id),
            Side::SELL => self.remove_from_map_asks(price, order_id),
        };
        if order.is_some() {
            self.bump_seq();
        }
        order
    }

    fn remove_from_map_bids(&mut self, price: Decimal, order_id: &str) -> Option<Order> {
        let key = BidKey(price);
        let level = self.bids.get_mut(&key)?;
        let idx = level.orders.iter().position(|o| o.id == order_id)?;
        let removed = level.orders.remove(idx)?;
        let rem = Self::remaining(&removed);
        level.total_quantity -= rem;
        if level.is_empty() {
            self.bids.remove(&key);
        }
        Some(removed)
    }

    fn remove_from_map_asks(&mut self, price: Decimal, order_id: &str) -> Option<Order> {
        let level = self.asks.get_mut(&price)?;
        let idx = level.orders.iter().position(|o| o.id == order_id)?;
        let removed = level.orders.remove(idx)?;
        let rem = Self::remaining(&removed);
        level.total_quantity -= rem;
        if level.is_empty() {
            self.asks.remove(&price);
        }
        Some(removed)
    }

    /// Look at (price, front maker-order, remaining qty) on the side
    /// OPPOSITE to the taker — without mutating. Used by the matching
    /// loop.
    pub fn peek_best_opposite(&self, taker_side: Side) -> Option<(Decimal, Order)> {
        match taker_side {
            Side::BUY => self
                .asks
                .values()
                .next()
                .and_then(|l| l.orders.front().map(|o| (l.price, o.clone()))),
            Side::SELL => self
                .bids
                .values()
                .next()
                .and_then(|l| l.orders.front().map(|o| (l.price, o.clone()))),
        }
    }

    /// How many orders are currently resting on the book.
    pub fn total_orders(&self) -> usize {
        self.id_index.len()
    }

    /// Build a top-N-per-side snapshot.
    pub fn snapshot(&self, depth: usize) -> (Vec<(Decimal, Decimal, u32)>, Vec<(Decimal, Decimal, u32)>) {
        let bids: Vec<(Decimal, Decimal, u32)> = self
            .bids
            .values()
            .take(depth)
            .map(|l| (l.price, l.total_quantity, l.count()))
            .collect();
        let asks: Vec<(Decimal, Decimal, u32)> = self
            .asks
            .values()
            .take(depth)
            .map(|l| (l.price, l.total_quantity, l.count()))
            .collect();
        (bids, asks)
    }

    /// Get a resting order by id (read-only).
    pub fn get(&self, order_id: &str) -> Option<&Order> {
        let (side, price) = self.id_index.get(order_id)?;
        match side {
            Side::BUY => self
                .bids
                .get(&BidKey(*price))?
                .orders
                .iter()
                .find(|o| o.id == order_id),
            Side::SELL => self
                .asks
                .get(price)?
                .orders
                .iter()
                .find(|o| o.id == order_id),
        }
    }

    /// Helper used by matching: mark an order as fully filled /
    /// cancelled without needing to go through the two-phase
    /// peek-then-pop dance. Safe to call even if `order_id` isn't on
    /// the book.
    pub fn mark_terminal(&mut self, order_id: &str, status: OrderStatus, reason: String) -> Option<Order> {
        let mut removed = self.remove(order_id)?;
        removed.status = status;
        removed.reason = reason;
        Some(removed)
    }
}
