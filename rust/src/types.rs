//! Domain types + shared enums.
//!
//! Everything that crosses the NAPI boundary is either (a) a simple
//! enum, (b) a plain struct of primitive types, or (c) a `String`
//! that represents an arbitrary-precision `Decimal`. Decimals are
//! serialised as strings so the JS side (decimal.js) and the Rust
//! side (rust_decimal) stay exact — no float loss on the wire.
//!
//! Orders + Trades are `Clone`-cheap structs (a handful of strings
//! + numbers). The matching core clones freely; that's preferable
//! to reference-counting here because it keeps lifetimes straight
//! without needing `Rc` / `Arc`.

use napi_derive::napi;
use rust_decimal::Decimal;

// ─── Enums — each one gets a JS-facing string representation ─────

#[napi(string_enum)]
#[derive(Debug, PartialEq, Eq)]
pub enum Side {
    BUY,
    SELL,
}

impl Side {
    pub fn opposite(self) -> Side {
        match self {
            Side::BUY => Side::SELL,
            Side::SELL => Side::BUY,
        }
    }
}

#[napi(string_enum)]
#[derive(Debug, PartialEq, Eq)]
pub enum OrderType {
    LIMIT,
    MARKET,
}

#[napi(string_enum)]
#[derive(Debug, PartialEq, Eq)]
pub enum TimeInForce {
    GTC,
    IOC,
    FOK,
}

#[napi(string_enum)]
#[derive(Debug, PartialEq, Eq)]
pub enum OrderStatus {
    OPEN,
    PARTIALLY_FILLED,
    FILLED,
    CANCELLED,
    REJECTED,
}

#[napi(string_enum)]
#[derive(Debug, PartialEq, Eq)]
pub enum SelfTradePolicy {
    REJECT_TAKER,
    CANCEL_MAKER,
    DECREMENT,
}

// ─── Orders + Trades — the napi-object structs that cross FFI ───

#[napi(object)]
#[derive(Debug, Clone)]
pub struct Order {
    pub id: String,
    pub user_id: String,
    pub symbol: String,
    pub side: Side,
    // `type` is a reserved keyword in Rust, so we use `kind` internally
    // but expose it as `type` on the JS side.
    #[napi(js_name = "type")]
    pub kind: OrderType,
    pub tif: TimeInForce,
    /// null for MARKET, string-serialised Decimal for LIMIT.
    pub price: Option<String>,
    /// Decimal as string.
    pub quantity: String,
    /// Decimal as string.
    pub filled: String,
    pub status: OrderStatus,
    pub created_at: i64,
    pub updated_at: i64,
    pub reason: String,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct Trade {
    pub id: String,
    pub symbol: String,
    /// The maker's resting price.
    pub price: String,
    pub quantity: String,
    pub maker_order_id: String,
    pub maker_user_id: String,
    pub taker_order_id: String,
    pub taker_user_id: String,
    pub taker_side: Side,
    pub created_at: i64,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct Level {
    pub price: String,
    pub quantity: String,
    pub order_count: u32,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct BookSnapshot {
    pub symbol: String,
    pub bids: Vec<Level>,
    pub asks: Vec<Level>,
    pub sequence: u32,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct MatchResult {
    pub order: Order,
    pub trades: Vec<Trade>,
    pub modified_maker_orders: Vec<Order>,
}

// ─── Decimal helpers — keep serialization centralised ─────────────

/// Parse a Decimal from a string. Returns an error if the string is
/// not a valid decimal (we surface this to the JS layer as a NAPI
/// error via `napi::Error::from_reason`).
pub fn parse_decimal(raw: &str) -> Result<Decimal, String> {
    raw.parse::<Decimal>()
        .map_err(|e| format!("invalid decimal '{}': {}", raw, e))
}

/// Serialise a Decimal back to a string. We normalise trailing zeros
/// so "1.00" and "1" compare equal on the JS side — decimal.js
/// would otherwise see these as different string representations.
pub fn decimal_to_string(d: Decimal) -> String {
    d.normalize().to_string()
}

/// Current epoch millis. Extracted so tests can stub it later.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
