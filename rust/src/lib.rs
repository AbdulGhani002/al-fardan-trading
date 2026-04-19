//! NAPI entry point — exposes the pure-Rust core to Node.
//!
//! The JS side sees one class, `TradingEngine`, with the same shape
//! the original TypeScript implementation had. All state lives inside
//! the Rust object; the JS wrapper just forwards calls.
//!
//! Decimals cross the FFI boundary as strings. Enum values are the
//! napi `string_enum` representations (same casing as the original
//! TS enums so the JS side doesn't have to translate).

use std::collections::HashMap;

use napi::bindgen_prelude::*;
use napi_derive::napi;
use ulid::Ulid;

mod matching;
mod orderbook;
mod types;

#[cfg(test)]
mod tests;

use orderbook::OrderBook;
use types::{
    decimal_to_string, now_ms, parse_decimal, BookSnapshot, Level, MatchResult, Order,
    OrderStatus, OrderType, SelfTradePolicy, Side, TimeInForce, Trade,
};

// Re-export for downstream doc + integration tests
pub use matching::submit as core_submit;

/// Constructor parameters for `new TradingEngine({...})` on the JS side.
#[napi(object)]
pub struct EngineOptions {
    pub stp_policy: Option<SelfTradePolicy>,
}

/// Input params for `engine.submit(...)` on the JS side.
#[napi(object)]
pub struct SubmitParams {
    pub user_id: String,
    pub symbol: String,
    pub side: Side,
    #[napi(js_name = "type")]
    pub kind: OrderType,
    pub tif: TimeInForce,
    /// Optional for MARKET; required for LIMIT. String-serialised Decimal.
    pub price: Option<String>,
    /// String-serialised Decimal.
    pub quantity: String,
    pub order_id: Option<String>,
}

/// The JS-facing engine. Holds one `OrderBook` per symbol.
#[napi]
pub struct TradingEngine {
    books: HashMap<String, OrderBook>,
    stp_policy: SelfTradePolicy,
}

#[napi]
impl TradingEngine {
    #[napi(constructor)]
    pub fn new(opts: Option<EngineOptions>) -> Self {
        let stp_policy = opts
            .and_then(|o| o.stp_policy)
            .unwrap_or(SelfTradePolicy::REJECT_TAKER);
        Self {
            books: HashMap::new(),
            stp_policy,
        }
    }

    /// Submit a new order. Matches against the book + returns trades
    /// + modified maker orders + the final taker state.
    #[napi]
    pub fn submit(&mut self, params: SubmitParams) -> Result<MatchResult> {
        // Validate price for LIMIT at the boundary before entering the
        // core — gives clearer error messages for bad JS input.
        if params.kind == OrderType::LIMIT {
            let price_str = params
                .price
                .as_ref()
                .ok_or_else(|| Error::new(Status::InvalidArg, "LIMIT orders require a price"))?;
            if let Err(e) = parse_decimal(price_str) {
                return Err(Error::new(Status::InvalidArg, e));
            }
        }
        if let Err(e) = parse_decimal(&params.quantity) {
            return Err(Error::new(Status::InvalidArg, e));
        }

        let order = build_order(params);
        let book = self
            .books
            .entry(order.symbol.clone())
            .or_insert_with(|| OrderBook::new(order.symbol.clone()));

        let result = matching::submit(book, order, self.stp_policy);
        Ok(result)
    }

    /// Cancel a resting order. Returns the cancelled order or null.
    #[napi]
    pub fn cancel(
        &mut self,
        symbol: String,
        order_id: String,
        reason: Option<String>,
    ) -> Option<Order> {
        let book = self.books.get_mut(&symbol)?;
        let mut cancelled = book.remove(&order_id)?;
        cancelled.status = OrderStatus::CANCELLED;
        cancelled.reason = reason.unwrap_or_else(|| "user cancelled".to_string());
        cancelled.updated_at = now_ms();
        Some(cancelled)
    }

    /// Build a top-of-book snapshot for rendering / WS broadcast.
    #[napi]
    pub fn snapshot(&self, symbol: String, depth: Option<u32>) -> Option<BookSnapshot> {
        let book = self.books.get(&symbol)?;
        let depth_n = depth.unwrap_or(20) as usize;
        let (bids, asks) = book.snapshot(depth_n);
        Some(BookSnapshot {
            symbol: symbol.clone(),
            sequence: book.sequence,
            bids: bids
                .into_iter()
                .map(|(p, q, c)| Level {
                    price: decimal_to_string(p),
                    quantity: decimal_to_string(q),
                    order_count: c,
                })
                .collect(),
            asks: asks
                .into_iter()
                .map(|(p, q, c)| Level {
                    price: decimal_to_string(p),
                    quantity: decimal_to_string(q),
                    order_count: c,
                })
                .collect(),
        })
    }

    /// Look up a resting order by id.
    #[napi]
    pub fn get_order(&self, symbol: String, order_id: String) -> Option<Order> {
        self.books.get(&symbol)?.get(&order_id).cloned()
    }

    /// All symbols with at least one book created.
    #[napi]
    pub fn list_symbols(&self) -> Vec<String> {
        self.books.keys().cloned().collect()
    }

    /// Total resting orders across all symbols.
    #[napi]
    pub fn total_resting_orders(&self) -> u32 {
        self.books.values().map(|b| b.total_orders() as u32).sum()
    }
}

// ─── Helpers ────────────────────────────────────────────────────────

fn build_order(p: SubmitParams) -> Order {
    let now = now_ms();
    let is_market = matches!(p.kind, OrderType::MARKET);
    Order {
        id: p.order_id.unwrap_or_else(|| Ulid::new().to_string()),
        user_id: p.user_id,
        symbol: p.symbol,
        side: p.side,
        kind: p.kind,
        tif: p.tif,
        price: if is_market { None } else { p.price },
        quantity: p.quantity,
        filled: "0".to_string(),
        status: OrderStatus::OPEN,
        created_at: now,
        updated_at: now,
        reason: String::new(),
    }
}

// Re-export napi-built trade + order types so downstream consumers
// don't need to reach into `types::`.
pub use types::{
    BookSnapshot as NapiBookSnapshot, Level as NapiLevel, MatchResult as NapiMatchResult,
    Order as NapiOrder, OrderStatus as NapiOrderStatus, OrderType as NapiOrderType,
    SelfTradePolicy as NapiSelfTradePolicy, Side as NapiSide, TimeInForce as NapiTimeInForce,
    Trade as NapiTrade,
};
