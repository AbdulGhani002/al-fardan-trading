//! Matching engine — pure-Rust, deterministic.
//!
//! Public function `submit` takes a mutable `OrderBook` + an incoming
//! `Order` + an STP policy, and returns the result (final taker
//! state, trades produced, modified maker orders).
//!
//! Everything here mirrors the TypeScript reference implementation
//! 1:1 so the 26 TS tests continue to describe the spec. Small
//! refactors for Rust-idiomatic control flow, but the algorithm is
//! identical: price-time priority, FIFO at each level, check self-
//! trade, consume the maker, repeat until taker is filled / no more
//! crossing levels.

use rust_decimal::Decimal;
use ulid::Ulid;

use crate::orderbook::OrderBook;
use crate::types::{
    decimal_to_string, now_ms, parse_decimal, MatchResult, Order, OrderStatus, OrderType,
    SelfTradePolicy, Side, TimeInForce, Trade,
};

/// Does the taker's price cross the maker's? MARKET orders always
/// cross (price == None).
fn crosses(taker_side: Side, taker_price: &Option<Decimal>, maker_price: Decimal) -> bool {
    match taker_price {
        None => true,
        Some(tp) => match taker_side {
            Side::BUY => *tp >= maker_price,
            Side::SELL => *tp <= maker_price,
        },
    }
}

/// Sum potentially-matchable quantity on the opposite side for FOK.
/// Walks resting orders and counts only those that:
///   (1) cross the taker's limit price, and
///   (2) aren't the same user (for FOK feasibility we skip self-
///       trades; the ACTUAL matching loop decides what to do with
///       them based on STP policy).
fn available(book: &OrderBook, taker: &Order) -> Decimal {
    let taker_price = taker
        .price
        .as_ref()
        .and_then(|p| p.parse::<Decimal>().ok());
    let taker_qty: Decimal = taker.quantity.parse().unwrap_or(Decimal::ZERO);
    let taker_filled: Decimal = taker.filled.parse().unwrap_or(Decimal::ZERO);
    let need = taker_qty - taker_filled;

    let mut total = Decimal::ZERO;

    let levels_iter: Box<dyn Iterator<Item = (Decimal, &crate::orderbook::PriceLevel)>> = match taker.side {
        Side::BUY => Box::new(book.asks.iter().map(|(p, l)| (*p, l))),
        Side::SELL => Box::new(book.bids.iter().map(|(bk, l)| (bk.0, l))),
    };

    for (price, level) in levels_iter {
        if !crosses(taker.side, &taker_price, price) {
            break;
        }
        for order in level.orders.iter() {
            if order.user_id == taker.user_id {
                continue;
            }
            let qty: Decimal = order.quantity.parse().unwrap_or(Decimal::ZERO);
            let filled: Decimal = order.filled.parse().unwrap_or(Decimal::ZERO);
            total += qty - filled;
            if total >= need {
                return total;
            }
        }
    }
    total
}

/// Produce a rejection of `taker` with the given reason.
fn rejected(mut taker: Order, reason: &str) -> Order {
    taker.status = OrderStatus::REJECTED;
    taker.reason = reason.to_string();
    taker.updated_at = now_ms();
    taker
}

/// The core entry point. `taker` should be fresh (filled=0, status=OPEN)
/// and its id already assigned.
pub fn submit(
    book: &mut OrderBook,
    mut taker: Order,
    stp_policy: SelfTradePolicy,
) -> MatchResult {
    // ─── Validate ──────────────────────────────────────────────
    let taker_qty = match parse_decimal(&taker.quantity) {
        Ok(q) if q > Decimal::ZERO => q,
        _ => {
            return MatchResult {
                order: rejected(taker, "quantity must be > 0"),
                trades: vec![],
                modified_maker_orders: vec![],
            };
        }
    };

    if taker.kind == OrderType::LIMIT {
        let price_str = match taker.price.clone() {
            Some(p) => p,
            None => {
                return MatchResult {
                    order: rejected(taker, "LIMIT orders require a positive price"),
                    trades: vec![],
                    modified_maker_orders: vec![],
                };
            }
        };
        match parse_decimal(&price_str) {
            Ok(p) if p > Decimal::ZERO => {}
            _ => {
                return MatchResult {
                    order: rejected(taker, "LIMIT orders require a positive price"),
                    trades: vec![],
                    modified_maker_orders: vec![],
                };
            }
        }
    }

    if taker.kind == OrderType::MARKET {
        // Ignore any supplied price on a market order.
        taker.price = None;
    }

    // ─── FOK preflight ────────────────────────────────────────
    if taker.tif == TimeInForce::FOK {
        let can_fill = available(book, &taker);
        if can_fill < taker_qty {
            return MatchResult {
                order: rejected(taker, "FOK: insufficient liquidity to fully fill"),
                trades: vec![],
                modified_maker_orders: vec![],
            };
        }
    }

    // ─── Matching loop ────────────────────────────────────────
    let mut trades: Vec<Trade> = Vec::new();
    let mut modified: Vec<Order> = Vec::new();
    let opposite_side = taker.side.opposite();
    let taker_limit_price = taker
        .price
        .as_ref()
        .and_then(|p| p.parse::<Decimal>().ok());

    loop {
        // Already fully filled?
        let filled: Decimal = taker.filled.parse().unwrap_or(Decimal::ZERO);
        if filled >= taker_qty {
            break;
        }

        // Peek the best opposite maker
        let best = book.peek_best_opposite(taker.side);
        let (maker_price, maker) = match best {
            Some((price, order)) => (price, order),
            None => break,
        };

        if !crosses(taker.side, &taker_limit_price, maker_price) {
            break;
        }

        // ─── Self-trade check ────────────────────────────────
        if maker.user_id == taker.user_id {
            match stp_policy {
                SelfTradePolicy::REJECT_TAKER => {
                    let rej = rejected(taker, "self-trade would occur; rejected");
                    return MatchResult {
                        order: rej,
                        trades,
                        modified_maker_orders: modified,
                    };
                }
                SelfTradePolicy::CANCEL_MAKER => {
                    // Remove the maker; record a cancelled mod.
                    if let Some(mut cancelled) = book.remove(&maker.id) {
                        cancelled.status = OrderStatus::CANCELLED;
                        cancelled.reason = "self-trade prevention: cancelled maker".to_string();
                        cancelled.updated_at = now_ms();
                        modified.push(cancelled);
                    }
                    continue;
                }
                SelfTradePolicy::DECREMENT => {
                    // Consume matching qty from both without emitting a trade.
                    let taker_rem = taker_qty - filled;
                    let maker_qty: Decimal = maker.quantity.parse().unwrap_or(Decimal::ZERO);
                    let maker_filled: Decimal = maker.filled.parse().unwrap_or(Decimal::ZERO);
                    let maker_rem = maker_qty - maker_filled;
                    let dec = std::cmp::min(taker_rem, maker_rem);

                    // Advance taker filled
                    let new_taker_filled = filled + dec;
                    taker.filled = decimal_to_string(new_taker_filled);
                    taker.updated_at = now_ms();

                    // Update or remove maker
                    let new_maker_filled = maker_filled + dec;
                    if new_maker_filled >= maker_qty {
                        let mut done = maker.clone();
                        done.filled = decimal_to_string(new_maker_filled);
                        done.status = OrderStatus::FILLED;
                        done.reason = "self-trade prevention: decremented".to_string();
                        done.updated_at = now_ms();
                        book.pop_front_filled(opposite_side, maker_price);
                        modified.push(done);
                    } else {
                        let mut updated = maker.clone();
                        updated.filled = decimal_to_string(new_maker_filled);
                        updated.status = OrderStatus::PARTIALLY_FILLED;
                        updated.updated_at = now_ms();
                        book.apply_front_update(opposite_side, maker_price, updated.clone());
                        modified.push(updated);
                    }
                    continue;
                }
            }
        }

        // ─── Produce a trade ─────────────────────────────────
        let taker_rem = taker_qty - filled;
        let maker_qty: Decimal = maker.quantity.parse().unwrap_or(Decimal::ZERO);
        let maker_filled: Decimal = maker.filled.parse().unwrap_or(Decimal::ZERO);
        let maker_rem = maker_qty - maker_filled;
        let match_qty = std::cmp::min(taker_rem, maker_rem);
        let ts = now_ms();

        let trade = Trade {
            id: Ulid::new().to_string(),
            symbol: taker.symbol.clone(),
            price: decimal_to_string(maker_price),
            quantity: decimal_to_string(match_qty),
            maker_order_id: maker.id.clone(),
            maker_user_id: maker.user_id.clone(),
            taker_order_id: taker.id.clone(),
            taker_user_id: taker.user_id.clone(),
            taker_side: taker.side,
            created_at: ts,
        };
        trades.push(trade);

        // Advance taker
        let new_taker_filled = filled + match_qty;
        taker.filled = decimal_to_string(new_taker_filled);
        taker.updated_at = ts;

        // Advance maker + update book
        let new_maker_filled = maker_filled + match_qty;
        if new_maker_filled >= maker_qty {
            let mut done = maker.clone();
            done.filled = decimal_to_string(new_maker_filled);
            done.status = OrderStatus::FILLED;
            done.updated_at = ts;
            book.pop_front_filled(opposite_side, maker_price);
            modified.push(done);
        } else {
            let mut updated = maker.clone();
            updated.filled = decimal_to_string(new_maker_filled);
            updated.status = OrderStatus::PARTIALLY_FILLED;
            updated.updated_at = ts;
            book.apply_front_update(opposite_side, maker_price, updated.clone());
            modified.push(updated);
        }
    }

    // ─── Finalise the taker's status ───────────────────────────
    let filled_total: Decimal = taker.filled.parse().unwrap_or(Decimal::ZERO);
    let fully_filled = filled_total >= taker_qty;
    taker.updated_at = now_ms();

    if fully_filled {
        taker.status = OrderStatus::FILLED;
        return MatchResult {
            order: taker,
            trades,
            modified_maker_orders: modified,
        };
    }

    // Not fully filled — apply TIF rules
    if taker.kind == OrderType::MARKET {
        taker.status = if filled_total > Decimal::ZERO {
            OrderStatus::PARTIALLY_FILLED
        } else {
            OrderStatus::CANCELLED
        };
        taker.reason = "MARKET: insufficient liquidity for full fill".to_string();
        return MatchResult {
            order: taker,
            trades,
            modified_maker_orders: modified,
        };
    }

    if taker.tif == TimeInForce::IOC {
        taker.status = if filled_total > Decimal::ZERO {
            OrderStatus::PARTIALLY_FILLED
        } else {
            OrderStatus::CANCELLED
        };
        taker.reason = "IOC: remainder cancelled".to_string();
        return MatchResult {
            order: taker,
            trades,
            modified_maker_orders: modified,
        };
    }

    // GTC LIMIT — rest the remainder on the book
    taker.status = if filled_total > Decimal::ZERO {
        OrderStatus::PARTIALLY_FILLED
    } else {
        OrderStatus::OPEN
    };
    let _ = book.add_resting(taker.clone());
    MatchResult {
        order: taker,
        trades,
        modified_maker_orders: modified,
    }
}
