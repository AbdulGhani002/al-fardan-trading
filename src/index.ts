/**
 * Al-Fardan Trading — package entry point.
 *
 * Re-exports the public surface. Downstream modules (API / WS /
 * persistence / CRM integration) should import from here, not from
 * internal paths.
 */

export { TradingEngine } from './core/engine.js';
export { OrderBook } from './core/orderbook.js';
export { submit } from './core/matching.js';
export type {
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
} from './core/types.js';
