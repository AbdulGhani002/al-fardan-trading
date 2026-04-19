//! Pure-Rust unit tests for the matching engine.
//!
//! These run under `cargo test` without touching Node — the NAPI
//! boundary is irrelevant to correctness. When we change the core,
//! these tests are the spec; the TypeScript integration tests verify
//! the FFI plumbing, not the algorithm.

use rust_decimal::Decimal;
use rust_decimal_macros::dec;

use crate::matching::submit;
use crate::orderbook::OrderBook;
use crate::types::{
    decimal_to_string, now_ms, Order, OrderStatus, OrderType, SelfTradePolicy, Side, TimeInForce,
};

fn limit(user: &str, side: Side, price: &str, qty: &str, tif: TimeInForce) -> Order {
    let now = now_ms();
    Order {
        id: format!("order-{}-{}-{}", user, side_str(side), ulid::Ulid::new()),
        user_id: user.to_string(),
        symbol: "BTC-USD".to_string(),
        side,
        kind: OrderType::LIMIT,
        tif,
        price: Some(price.to_string()),
        quantity: qty.to_string(),
        filled: "0".to_string(),
        status: OrderStatus::OPEN,
        created_at: now,
        updated_at: now,
        reason: String::new(),
    }
}

fn market(user: &str, side: Side, qty: &str, tif: TimeInForce) -> Order {
    let now = now_ms();
    Order {
        id: format!("order-{}-{}-{}", user, side_str(side), ulid::Ulid::new()),
        user_id: user.to_string(),
        symbol: "BTC-USD".to_string(),
        side,
        kind: OrderType::MARKET,
        tif,
        price: None,
        quantity: qty.to_string(),
        filled: "0".to_string(),
        status: OrderStatus::OPEN,
        created_at: now,
        updated_at: now,
        reason: String::new(),
    }
}

fn side_str(s: Side) -> &'static str {
    match s {
        Side::BUY => "buy",
        Side::SELL => "sell",
    }
}

// ─── Order book basics ─────────────────────────────────────────────

#[test]
fn non_crossing_limit_buy_rests() {
    let mut book = OrderBook::new("BTC-USD".to_string());
    let res = submit(
        &mut book,
        limit("alice", Side::BUY, "70000", "1", TimeInForce::GTC),
        SelfTradePolicy::REJECT_TAKER,
    );
    assert_eq!(res.order.status, OrderStatus::OPEN);
    assert!(res.trades.is_empty());

    let (bids, asks) = book.snapshot(20);
    assert_eq!(bids.len(), 1);
    assert_eq!(bids[0].0, dec!(70000));
    assert_eq!(bids[0].1, dec!(1));
    assert!(asks.is_empty());
}

#[test]
fn bids_descending_asks_ascending() {
    let mut book = OrderBook::new("BTC-USD".to_string());
    for (u, s, p) in [
        ("a", Side::BUY, "69000"),
        ("b", Side::BUY, "70000"),
        ("c", Side::BUY, "71000"),
        ("d", Side::SELL, "72000"),
        ("e", Side::SELL, "73000"),
        ("f", Side::SELL, "71500"),
    ] {
        submit(
            &mut book,
            limit(u, s, p, "1", TimeInForce::GTC),
            SelfTradePolicy::REJECT_TAKER,
        );
    }
    let (bids, asks) = book.snapshot(20);
    assert_eq!(
        bids.iter().map(|l| l.0).collect::<Vec<_>>(),
        vec![dec!(71000), dec!(70000), dec!(69000)]
    );
    assert_eq!(
        asks.iter().map(|l| l.0).collect::<Vec<_>>(),
        vec![dec!(71500), dec!(72000), dec!(73000)]
    );
}

#[test]
fn fifo_same_price_level() {
    let mut book = OrderBook::new("BTC-USD".to_string());
    submit(
        &mut book,
        limit("first", Side::SELL, "70000", "1", TimeInForce::GTC),
        SelfTradePolicy::REJECT_TAKER,
    );
    submit(
        &mut book,
        limit("second", Side::SELL, "70000", "1", TimeInForce::GTC),
        SelfTradePolicy::REJECT_TAKER,
    );
    let res = submit(
        &mut book,
        limit("buyer", Side::BUY, "70000", "1", TimeInForce::GTC),
        SelfTradePolicy::REJECT_TAKER,
    );
    assert_eq!(res.trades.len(), 1);
    assert_eq!(res.trades[0].maker_user_id, "first");
}

// ─── Matching: full + partial fills ────────────────────────────────

#[test]
fn limit_buy_matches_best_ask() {
    let mut book = OrderBook::new("BTC-USD".to_string());
    submit(
        &mut book,
        limit("seller", Side::SELL, "70000", "1", TimeInForce::GTC),
        SelfTradePolicy::REJECT_TAKER,
    );
    let res = submit(
        &mut book,
        limit("buyer", Side::BUY, "70000", "1", TimeInForce::GTC),
        SelfTradePolicy::REJECT_TAKER,
    );

    assert_eq!(res.trades.len(), 1);
    assert_eq!(res.trades[0].price, "70000");
    assert_eq!(res.trades[0].quantity, "1");
    assert_eq!(res.trades[0].taker_side, Side::BUY);
    assert_eq!(res.order.status, OrderStatus::FILLED);

    let (bids, asks) = book.snapshot(20);
    assert!(bids.is_empty());
    assert!(asks.is_empty());
}

#[test]
fn limit_buy_consumes_multiple_ask_levels() {
    let mut book = OrderBook::new("BTC-USD".to_string());
    submit(&mut book, limit("s1", Side::SELL, "70000", "0.5", TimeInForce::GTC), SelfTradePolicy::REJECT_TAKER);
    submit(&mut book, limit("s2", Side::SELL, "70100", "0.5", TimeInForce::GTC), SelfTradePolicy::REJECT_TAKER);
    submit(&mut book, limit("s3", Side::SELL, "70200", "0.5", TimeInForce::GTC), SelfTradePolicy::REJECT_TAKER);

    let res = submit(
        &mut book,
        limit("buyer", Side::BUY, "70200", "1.2", TimeInForce::GTC),
        SelfTradePolicy::REJECT_TAKER,
    );

    assert_eq!(res.trades.len(), 3);
    assert_eq!(res.trades[0].price, "70000");
    assert_eq!(res.trades[0].quantity, "0.5");
    assert_eq!(res.trades[1].price, "70100");
    assert_eq!(res.trades[1].quantity, "0.5");
    assert_eq!(res.trades[2].price, "70200");
    assert_eq!(res.trades[2].quantity, "0.2");
    assert_eq!(res.order.status, OrderStatus::FILLED);

    let (_, asks) = book.snapshot(20);
    assert_eq!(asks.len(), 1);
    assert_eq!(asks[0].0, dec!(70200));
    assert_eq!(asks[0].1, dec!(0.3));
}

#[test]
fn partial_taker_rests_remainder_on_gtc() {
    let mut book = OrderBook::new("BTC-USD".to_string());
    submit(&mut book, limit("s", Side::SELL, "70000", "0.3", TimeInForce::GTC), SelfTradePolicy::REJECT_TAKER);
    let res = submit(
        &mut book,
        limit("b", Side::BUY, "70000", "1", TimeInForce::GTC),
        SelfTradePolicy::REJECT_TAKER,
    );

    assert_eq!(res.trades.len(), 1);
    assert_eq!(res.order.status, OrderStatus::PARTIALLY_FILLED);
    assert_eq!(res.order.filled, "0.3");
    let (bids, asks) = book.snapshot(20);
    assert!(asks.is_empty());
    assert_eq!(bids[0].1, dec!(0.7));
}

#[test]
fn partial_maker_keeps_remainder() {
    let mut book = OrderBook::new("BTC-USD".to_string());
    submit(&mut book, limit("s", Side::SELL, "70000", "1", TimeInForce::GTC), SelfTradePolicy::REJECT_TAKER);
    let res = submit(
        &mut book,
        limit("b", Side::BUY, "70000", "0.3", TimeInForce::GTC),
        SelfTradePolicy::REJECT_TAKER,
    );
    assert_eq!(res.order.status, OrderStatus::FILLED);
    let (_, asks) = book.snapshot(20);
    assert_eq!(asks[0].1, dec!(0.7));
}

// ─── Time in force ──────────────────────────────────────────────────

#[test]
fn ioc_cancels_unfilled_remainder() {
    let mut book = OrderBook::new("BTC-USD".to_string());
    submit(&mut book, limit("s", Side::SELL, "70000", "0.3", TimeInForce::GTC), SelfTradePolicy::REJECT_TAKER);
    let res = submit(
        &mut book,
        limit("b", Side::BUY, "70000", "1", TimeInForce::IOC),
        SelfTradePolicy::REJECT_TAKER,
    );
    assert_eq!(res.trades.len(), 1);
    assert_eq!(res.order.status, OrderStatus::PARTIALLY_FILLED);
    assert!(res.order.reason.contains("IOC"));
    let (bids, _) = book.snapshot(20);
    assert!(bids.is_empty());
}

#[test]
fn ioc_with_no_liquidity_is_cancelled() {
    let mut book = OrderBook::new("BTC-USD".to_string());
    let res = submit(
        &mut book,
        limit("b", Side::BUY, "70000", "1", TimeInForce::IOC),
        SelfTradePolicy::REJECT_TAKER,
    );
    assert!(res.trades.is_empty());
    assert_eq!(res.order.status, OrderStatus::CANCELLED);
}

#[test]
fn fok_rejects_when_underfilled() {
    let mut book = OrderBook::new("BTC-USD".to_string());
    submit(&mut book, limit("s", Side::SELL, "70000", "0.3", TimeInForce::GTC), SelfTradePolicy::REJECT_TAKER);
    let res = submit(
        &mut book,
        limit("b", Side::BUY, "70000", "1", TimeInForce::FOK),
        SelfTradePolicy::REJECT_TAKER,
    );
    assert!(res.trades.is_empty());
    assert_eq!(res.order.status, OrderStatus::REJECTED);
    assert!(res.order.reason.contains("FOK"));
    let (_, asks) = book.snapshot(20);
    assert_eq!(asks[0].1, dec!(0.3));
}

#[test]
fn fok_fills_when_liquidity_exact() {
    let mut book = OrderBook::new("BTC-USD".to_string());
    submit(&mut book, limit("s1", Side::SELL, "70000", "0.5", TimeInForce::GTC), SelfTradePolicy::REJECT_TAKER);
    submit(&mut book, limit("s2", Side::SELL, "70100", "0.5", TimeInForce::GTC), SelfTradePolicy::REJECT_TAKER);
    let res = submit(
        &mut book,
        limit("b", Side::BUY, "70100", "1", TimeInForce::FOK),
        SelfTradePolicy::REJECT_TAKER,
    );
    assert_eq!(res.order.status, OrderStatus::FILLED);
    assert_eq!(res.trades.len(), 2);
}

// ─── MARKET ────────────────────────────────────────────────────────

#[test]
fn market_sweeps_levels() {
    let mut book = OrderBook::new("BTC-USD".to_string());
    submit(&mut book, limit("s1", Side::SELL, "70000", "0.5", TimeInForce::GTC), SelfTradePolicy::REJECT_TAKER);
    submit(&mut book, limit("s2", Side::SELL, "75000", "0.5", TimeInForce::GTC), SelfTradePolicy::REJECT_TAKER);
    let res = submit(
        &mut book,
        market("buyer", Side::BUY, "1", TimeInForce::IOC),
        SelfTradePolicy::REJECT_TAKER,
    );
    assert_eq!(res.trades.len(), 2);
    assert_eq!(res.trades[0].price, "70000");
    assert_eq!(res.trades[1].price, "75000");
    assert_eq!(res.order.status, OrderStatus::FILLED);
}

#[test]
fn market_partial_then_cancels() {
    let mut book = OrderBook::new("BTC-USD".to_string());
    submit(&mut book, limit("s", Side::SELL, "70000", "0.5", TimeInForce::GTC), SelfTradePolicy::REJECT_TAKER);
    let res = submit(
        &mut book,
        market("buyer", Side::BUY, "1", TimeInForce::IOC),
        SelfTradePolicy::REJECT_TAKER,
    );
    assert_eq!(res.trades.len(), 1);
    assert_eq!(res.order.status, OrderStatus::PARTIALLY_FILLED);
    let (bids, _) = book.snapshot(20);
    assert!(bids.is_empty());
}

#[test]
fn market_with_empty_book_is_cancelled() {
    let mut book = OrderBook::new("BTC-USD".to_string());
    let res = submit(
        &mut book,
        market("buyer", Side::BUY, "1", TimeInForce::IOC),
        SelfTradePolicy::REJECT_TAKER,
    );
    assert!(res.trades.is_empty());
    assert_eq!(res.order.status, OrderStatus::CANCELLED);
}

// ─── STP policies ─────────────────────────────────────────────────

#[test]
fn stp_reject_taker_on_self_trade() {
    let mut book = OrderBook::new("BTC-USD".to_string());
    submit(&mut book, limit("alice", Side::SELL, "70000", "1", TimeInForce::GTC), SelfTradePolicy::REJECT_TAKER);
    let res = submit(
        &mut book,
        limit("alice", Side::BUY, "70000", "1", TimeInForce::GTC),
        SelfTradePolicy::REJECT_TAKER,
    );
    assert_eq!(res.order.status, OrderStatus::REJECTED);
    assert!(res.order.reason.contains("self-trade"));
    assert!(res.trades.is_empty());
}

#[test]
fn stp_cancel_maker_skips_self_and_matches_next() {
    let mut book = OrderBook::new("BTC-USD".to_string());
    submit(&mut book, limit("alice", Side::SELL, "70000", "1", TimeInForce::GTC), SelfTradePolicy::CANCEL_MAKER);
    submit(&mut book, limit("bob",   Side::SELL, "70001", "1", TimeInForce::GTC), SelfTradePolicy::CANCEL_MAKER);
    let res = submit(
        &mut book,
        limit("alice", Side::BUY, "70001", "1", TimeInForce::GTC),
        SelfTradePolicy::CANCEL_MAKER,
    );
    assert_eq!(res.trades.len(), 1);
    assert_eq!(res.trades[0].maker_user_id, "bob");
    assert_eq!(res.trades[0].price, "70001");
    assert_eq!(res.order.status, OrderStatus::FILLED);
}

#[test]
fn stp_decrement_nets_both_sides_without_trade() {
    let mut book = OrderBook::new("BTC-USD".to_string());
    submit(&mut book, limit("alice", Side::SELL, "70000", "1", TimeInForce::GTC), SelfTradePolicy::DECREMENT);
    let res = submit(
        &mut book,
        limit("alice", Side::BUY, "70000", "0.4", TimeInForce::GTC),
        SelfTradePolicy::DECREMENT,
    );
    assert!(res.trades.is_empty());
    assert_eq!(res.order.status, OrderStatus::FILLED);
    assert_eq!(res.order.filled, "0.4");

    let (_, asks) = book.snapshot(20);
    assert_eq!(asks[0].1, dec!(0.6));
}

// ─── Cancel ────────────────────────────────────────────────────────

#[test]
fn cancel_removes_resting_order() {
    let mut book = OrderBook::new("BTC-USD".to_string());
    let submitted = submit(
        &mut book,
        limit("alice", Side::BUY, "70000", "1", TimeInForce::GTC),
        SelfTradePolicy::REJECT_TAKER,
    );
    let removed = book.remove(&submitted.order.id);
    assert!(removed.is_some());
    let (bids, _) = book.snapshot(20);
    assert!(bids.is_empty());
}

#[test]
fn cancel_unknown_id_is_none() {
    let mut book = OrderBook::new("BTC-USD".to_string());
    assert!(book.remove("nope").is_none());
}

// ─── Numerical integrity ──────────────────────────────────────────

#[test]
fn decimals_exact_on_0_1_plus_0_2() {
    let mut book = OrderBook::new("BTC-USD".to_string());
    submit(&mut book, limit("s", Side::SELL, "100", "0.1", TimeInForce::GTC), SelfTradePolicy::REJECT_TAKER);
    submit(&mut book, limit("s", Side::SELL, "100", "0.2", TimeInForce::GTC), SelfTradePolicy::REJECT_TAKER);
    let res = submit(
        &mut book,
        limit("b", Side::BUY, "100", "0.3", TimeInForce::GTC),
        SelfTradePolicy::REJECT_TAKER,
    );
    assert_eq!(res.order.status, OrderStatus::FILLED);
    assert_eq!(res.order.filled, "0.3");
    let total: Decimal = res
        .trades
        .iter()
        .map(|t| t.quantity.parse::<Decimal>().unwrap())
        .sum();
    assert_eq!(total, dec!(0.3));
}

#[test]
fn tiny_quantities_work() {
    let mut book = OrderBook::new("BTC-USD".to_string());
    submit(&mut book, limit("s", Side::SELL, "70000", "0.00000001", TimeInForce::GTC), SelfTradePolicy::REJECT_TAKER);
    let res = submit(
        &mut book,
        limit("b", Side::BUY, "70000", "0.00000001", TimeInForce::GTC),
        SelfTradePolicy::REJECT_TAKER,
    );
    assert_eq!(res.order.status, OrderStatus::FILLED);
}

#[test]
fn large_prices_and_quantities_work() {
    let mut book = OrderBook::new("BTC-USD".to_string());
    submit(&mut book, limit("s", Side::SELL, "1000000000", "10000", TimeInForce::GTC), SelfTradePolicy::REJECT_TAKER);
    let res = submit(
        &mut book,
        limit("b", Side::BUY, "1000000000", "10000", TimeInForce::GTC),
        SelfTradePolicy::REJECT_TAKER,
    );
    assert_eq!(res.order.status, OrderStatus::FILLED);
}

// Sanity check the decimal formatter doesn't leak precision
#[test]
fn decimal_to_string_normalises() {
    assert_eq!(decimal_to_string(dec!(1.100)), "1.1");
    assert_eq!(decimal_to_string(dec!(1.000)), "1");
    assert_eq!(decimal_to_string(dec!(0.000001)), "0.000001");
}
