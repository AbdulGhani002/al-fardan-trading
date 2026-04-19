/**
 * Wire-format helpers — Decimals become strings, enums stay strings.
 *
 * The engine hands us `Order.price: Decimal | null`, etc. Clients
 * only want stable JSON, so we serialise decimals to their fixed
 * string form (never scientific). Symmetric to the engine wrapper,
 * which does the reverse on input.
 */

import type Decimal from 'decimal.js';
import type { BookSnapshot, Level, MatchResult, Order, Trade } from '../core/types.js';

function d(x: Decimal): string {
  return x.toFixed();
}

export interface WireOrder {
  id: string;
  userId: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  type: 'LIMIT' | 'MARKET';
  tif: 'GTC' | 'IOC' | 'FOK';
  price: string | null;
  quantity: string;
  filled: string;
  status: 'OPEN' | 'PARTIALLY_FILLED' | 'FILLED' | 'CANCELLED' | 'REJECTED';
  createdAt: number;
  updatedAt: number;
  reason: string;
}

export interface WireTrade {
  id: string;
  symbol: string;
  price: string;
  quantity: string;
  makerOrderId: string;
  makerUserId: string;
  takerOrderId: string;
  takerUserId: string;
  takerSide: 'BUY' | 'SELL';
  createdAt: number;
}

export interface WireLevel {
  price: string;
  quantity: string;
  orderCount: number;
}

export interface WireSnapshot {
  symbol: string;
  bids: WireLevel[];
  asks: WireLevel[];
  sequence: number;
}

export interface WireMatchResult {
  order: WireOrder;
  trades: WireTrade[];
  modifiedMakerOrders: WireOrder[];
}

export function serializeOrder(o: Order): WireOrder {
  return {
    id: o.id,
    userId: o.userId,
    symbol: o.symbol,
    side: o.side,
    type: o.type,
    tif: o.tif,
    price: o.price ? d(o.price) : null,
    quantity: d(o.quantity),
    filled: d(o.filled),
    status: o.status,
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
    reason: o.reason,
  };
}

export function serializeTrade(t: Trade): WireTrade {
  return {
    id: t.id,
    symbol: t.symbol,
    price: d(t.price),
    quantity: d(t.quantity),
    makerOrderId: t.makerOrderId,
    makerUserId: t.makerUserId,
    takerOrderId: t.takerOrderId,
    takerUserId: t.takerUserId,
    takerSide: t.takerSide,
    createdAt: t.createdAt,
  };
}

export function serializeLevel(l: Level): WireLevel {
  return {
    price: d(l.price),
    quantity: d(l.quantity),
    orderCount: l.orderCount,
  };
}

export function serializeSnapshot(s: BookSnapshot): WireSnapshot {
  return {
    symbol: s.symbol,
    bids: s.bids.map(serializeLevel),
    asks: s.asks.map(serializeLevel),
    sequence: s.sequence,
  };
}

export function serializeMatchResult(r: MatchResult): WireMatchResult {
  return {
    order: serializeOrder(r.order),
    trades: r.trades.map(serializeTrade),
    modifiedMakerOrders: r.modifiedMakerOrders.map(serializeOrder),
  };
}
