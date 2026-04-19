/**
 * Al-Fardan Trading — package entry point.
 *
 * Re-exports the public surface. Downstream modules (API / WS /
 * persistence / CRM integration) should import from here, not from
 * internal paths.
 *
 * The matching logic lives in Rust (see `rust/`) and is exposed via
 * a NAPI binding. This package layers TypeScript-native types
 * (decimal.js, proper enums) + an event emitter on top.
 */

export { TradingEngine } from './core/engine.js';
export type { SubmitParams } from './core/engine.js';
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
