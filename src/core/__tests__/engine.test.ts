/**
 * Correctness tests for the matching engine.
 *
 * These tests are the spec — they describe exactly how the engine
 * should behave in every common + edge case. Keep them exhaustive;
 * every bug fixed in production should land with a test that would
 * have caught it.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import Decimal from 'decimal.js';
import { TradingEngine } from '../engine.js';
import type { SubmitParams } from '../engine.js';

let engine: TradingEngine;

beforeEach(() => {
  engine = new TradingEngine({ stpPolicy: 'REJECT_TAKER' });
});

const BASE: Pick<SubmitParams, 'symbol' | 'tif'> = {
  symbol: 'BTC-USD',
  tif: 'GTC',
};

function limit(
  userId: string,
  side: 'BUY' | 'SELL',
  price: string,
  qty: string,
  tif: SubmitParams['tif'] = 'GTC',
): SubmitParams {
  return {
    ...BASE,
    tif,
    userId,
    side,
    type: 'LIMIT',
    price: new Decimal(price),
    quantity: new Decimal(qty),
  };
}

function market(
  userId: string,
  side: 'BUY' | 'SELL',
  qty: string,
  tif: SubmitParams['tif'] = 'GTC',
): SubmitParams {
  return {
    ...BASE,
    tif,
    userId,
    side,
    type: 'MARKET',
    quantity: new Decimal(qty),
  };
}

// ─── Resting & snapshot ─────────────────────────────────────────────

describe('order book basics', () => {
  it('rests a non-crossing LIMIT buy on the bid side', () => {
    const res = engine.submit(limit('alice', 'BUY', '70000', '1'));
    expect(res.order.status).toBe('OPEN');
    expect(res.trades).toHaveLength(0);

    const snap = engine.snapshot('BTC-USD')!;
    expect(snap.bids).toHaveLength(1);
    expect(snap.bids[0]!.price.toString()).toBe('70000');
    expect(snap.bids[0]!.quantity.toString()).toBe('1');
    expect(snap.asks).toHaveLength(0);
  });

  it('rests a non-crossing LIMIT sell on the ask side', () => {
    engine.submit(limit('alice', 'BUY', '70000', '1'));
    const res = engine.submit(limit('bob', 'SELL', '71000', '2'));
    expect(res.order.status).toBe('OPEN');
    expect(res.trades).toHaveLength(0);

    const snap = engine.snapshot('BTC-USD')!;
    expect(snap.asks).toHaveLength(1);
    expect(snap.asks[0]!.price.toString()).toBe('71000');
    expect(snap.asks[0]!.quantity.toString()).toBe('2');
  });

  it('aggregates FIFO orders at the same price level', () => {
    engine.submit(limit('alice', 'BUY', '70000', '1'));
    engine.submit(limit('bob',   'BUY', '70000', '2'));
    engine.submit(limit('carol', 'BUY', '70000', '3'));
    const snap = engine.snapshot('BTC-USD')!;
    expect(snap.bids).toHaveLength(1);
    expect(snap.bids[0]!.quantity.toString()).toBe('6');
    expect(snap.bids[0]!.orderCount).toBe(3);
  });

  it('keeps bids descending + asks ascending by price', () => {
    engine.submit(limit('a', 'BUY',  '69000', '1'));
    engine.submit(limit('b', 'BUY',  '70000', '1'));
    engine.submit(limit('c', 'BUY',  '71000', '1'));   // doesn't cross yet (no asks)
    engine.submit(limit('d', 'SELL', '72000', '1'));
    engine.submit(limit('e', 'SELL', '73000', '1'));
    engine.submit(limit('f', 'SELL', '71500', '1'));

    const snap = engine.snapshot('BTC-USD')!;
    expect(snap.bids.map((l) => l.price.toString())).toEqual(['71000', '70000', '69000']);
    expect(snap.asks.map((l) => l.price.toString())).toEqual(['71500', '72000', '73000']);
  });
});


// ─── Simple matching ───────────────────────────────────────────────

describe('matching — full + partial fills', () => {
  it('matches a crossing LIMIT buy against the best ask', () => {
    engine.submit(limit('seller', 'SELL', '70000', '1'));
    const res = engine.submit(limit('buyer', 'BUY', '70000', '1'));

    expect(res.trades).toHaveLength(1);
    expect(res.trades[0]!.price.toString()).toBe('70000');
    expect(res.trades[0]!.quantity.toString()).toBe('1');
    expect(res.trades[0]!.takerSide).toBe('BUY');
    expect(res.order.status).toBe('FILLED');
    expect(res.order.filled.toString()).toBe('1');

    const snap = engine.snapshot('BTC-USD')!;
    expect(snap.bids).toHaveLength(0);
    expect(snap.asks).toHaveLength(0);
  });

  it('matches a LIMIT buy against multiple asks at different prices', () => {
    engine.submit(limit('s1', 'SELL', '70000', '0.5'));
    engine.submit(limit('s2', 'SELL', '70100', '0.5'));
    engine.submit(limit('s3', 'SELL', '70200', '0.5'));

    const res = engine.submit(limit('buyer', 'BUY', '70200', '1.2'));

    // Should fill at 70000 (0.5), 70100 (0.5), 70200 (0.2) — 3 trades total
    expect(res.trades).toHaveLength(3);
    expect(res.trades[0]!.price.toString()).toBe('70000');
    expect(res.trades[0]!.quantity.toString()).toBe('0.5');
    expect(res.trades[1]!.price.toString()).toBe('70100');
    expect(res.trades[1]!.quantity.toString()).toBe('0.5');
    expect(res.trades[2]!.price.toString()).toBe('70200');
    expect(res.trades[2]!.quantity.toString()).toBe('0.2');
    expect(res.order.status).toBe('FILLED');
    expect(res.order.filled.toString()).toBe('1.2');

    // Remaining ask at 70200 should be 0.3
    const snap = engine.snapshot('BTC-USD')!;
    expect(snap.asks).toHaveLength(1);
    expect(snap.asks[0]!.price.toString()).toBe('70200');
    expect(snap.asks[0]!.quantity.toString()).toBe('0.3');
  });

  it('partially fills the taker and rests the remainder (GTC)', () => {
    engine.submit(limit('s', 'SELL', '70000', '0.3'));
    const res = engine.submit(limit('b', 'BUY', '70000', '1'));

    expect(res.trades).toHaveLength(1);
    expect(res.trades[0]!.quantity.toString()).toBe('0.3');
    expect(res.order.status).toBe('PARTIALLY_FILLED');
    expect(res.order.filled.toString()).toBe('0.3');

    const snap = engine.snapshot('BTC-USD')!;
    expect(snap.asks).toHaveLength(0);
    expect(snap.bids).toHaveLength(1);
    expect(snap.bids[0]!.quantity.toString()).toBe('0.7');
  });

  it('partially fills the maker and keeps its remainder on the book', () => {
    engine.submit(limit('s', 'SELL', '70000', '1'));
    const res = engine.submit(limit('b', 'BUY', '70000', '0.3'));

    expect(res.trades).toHaveLength(1);
    expect(res.trades[0]!.quantity.toString()).toBe('0.3');
    expect(res.order.status).toBe('FILLED');

    const snap = engine.snapshot('BTC-USD')!;
    expect(snap.asks).toHaveLength(1);
    expect(snap.asks[0]!.quantity.toString()).toBe('0.7');
  });
});


// ─── Price-time priority ───────────────────────────────────────────

describe('matching — FIFO at a price level', () => {
  it('fills the earliest resting order first at the same price', () => {
    engine.submit(limit('first',  'SELL', '70000', '1'));
    engine.submit(limit('second', 'SELL', '70000', '1'));
    const res = engine.submit(limit('buyer', 'BUY', '70000', '1'));

    expect(res.trades).toHaveLength(1);
    // The earlier-arrived seller 'first' should be the maker
    expect(res.trades[0]!.makerUserId).toBe('first');
  });
});


// ─── TIF: IOC / FOK ─────────────────────────────────────────────────

describe('time in force', () => {
  it('IOC — cancels unfilled remainder instead of resting', () => {
    engine.submit(limit('s', 'SELL', '70000', '0.3'));
    const res = engine.submit(limit('b', 'BUY', '70000', '1', 'IOC'));

    expect(res.trades).toHaveLength(1);
    expect(res.trades[0]!.quantity.toString()).toBe('0.3');
    expect(res.order.status).toBe('PARTIALLY_FILLED');
    expect(res.order.reason).toBe('IOC: remainder cancelled');

    const snap = engine.snapshot('BTC-USD')!;
    expect(snap.bids).toHaveLength(0);    // no remainder resting
  });

  it('IOC with zero matchable liquidity returns CANCELLED', () => {
    const res = engine.submit(limit('b', 'BUY', '70000', '1', 'IOC'));
    expect(res.trades).toHaveLength(0);
    expect(res.order.status).toBe('CANCELLED');
  });

  it('FOK — rejects when it cannot be fully filled', () => {
    engine.submit(limit('s', 'SELL', '70000', '0.3'));
    const res = engine.submit(limit('b', 'BUY', '70000', '1', 'FOK'));

    expect(res.trades).toHaveLength(0);
    expect(res.order.status).toBe('REJECTED');
    expect(res.order.reason).toContain('FOK');

    // Book is UNCHANGED — existing seller still resting
    const snap = engine.snapshot('BTC-USD')!;
    expect(snap.asks[0]!.quantity.toString()).toBe('0.3');
  });

  it('FOK — fills fully when enough liquidity exists', () => {
    engine.submit(limit('s1', 'SELL', '70000', '0.5'));
    engine.submit(limit('s2', 'SELL', '70100', '0.5'));
    const res = engine.submit(limit('b', 'BUY', '70100', '1', 'FOK'));

    expect(res.order.status).toBe('FILLED');
    expect(res.trades).toHaveLength(2);
  });
});


// ─── MARKET orders ──────────────────────────────────────────────────

describe('MARKET orders', () => {
  it('fills at available prices regardless of price level', () => {
    engine.submit(limit('s1', 'SELL', '70000', '0.5'));
    engine.submit(limit('s2', 'SELL', '75000', '0.5'));
    const res = engine.submit(market('buyer', 'BUY', '1'));

    expect(res.trades).toHaveLength(2);
    expect(res.trades[0]!.price.toString()).toBe('70000');
    expect(res.trades[1]!.price.toString()).toBe('75000');
    expect(res.order.status).toBe('FILLED');
  });

  it('partially fills and cancels remainder when liquidity runs out', () => {
    engine.submit(limit('s', 'SELL', '70000', '0.5'));
    const res = engine.submit(market('buyer', 'BUY', '1'));

    expect(res.trades).toHaveLength(1);
    expect(res.trades[0]!.quantity.toString()).toBe('0.5');
    expect(res.order.status).toBe('PARTIALLY_FILLED');

    const snap = engine.snapshot('BTC-USD')!;
    expect(snap.bids).toHaveLength(0);    // market orders never rest
  });

  it('is fully cancelled when there is no opposing liquidity', () => {
    const res = engine.submit(market('buyer', 'BUY', '1'));
    expect(res.trades).toHaveLength(0);
    expect(res.order.status).toBe('CANCELLED');
  });
});


// ─── Self-trade prevention ─────────────────────────────────────────

describe('self-trade prevention (STP)', () => {
  it('REJECT_TAKER — rejects if the user would self-trade', () => {
    engine.submit(limit('alice', 'SELL', '70000', '1'));
    const res = engine.submit(limit('alice', 'BUY', '70000', '1'));
    expect(res.order.status).toBe('REJECTED');
    expect(res.order.reason).toContain('self-trade');
    expect(res.trades).toHaveLength(0);
  });

  it('CANCEL_MAKER — cancels the resting maker and moves on', () => {
    const e = new TradingEngine({ stpPolicy: 'CANCEL_MAKER' });
    e.submit(limit('alice', 'SELL', '70000', '1'));
    e.submit(limit('bob',   'SELL', '70001', '1'));
    const res = e.submit(limit('alice', 'BUY', '70001', '1'));

    // alice's own sell got cancelled; alice's buy filled against bob's sell
    expect(res.trades).toHaveLength(1);
    expect(res.trades[0]!.makerUserId).toBe('bob');
    expect(res.trades[0]!.price.toString()).toBe('70001');
    expect(res.order.status).toBe('FILLED');
  });

  it('DECREMENT — reduces both sides without a trade', () => {
    const e = new TradingEngine({ stpPolicy: 'DECREMENT' });
    e.submit(limit('alice', 'SELL', '70000', '1'));
    const res = e.submit(limit('alice', 'BUY', '70000', '0.4'));

    // No trade, taker fully "filled" via decrement, maker resized to 0.6
    expect(res.trades).toHaveLength(0);
    expect(res.order.status).toBe('FILLED');
    expect(res.order.filled.toString()).toBe('0.4');

    const snap = e.snapshot('BTC-USD')!;
    expect(snap.asks).toHaveLength(1);
    expect(snap.asks[0]!.quantity.toString()).toBe('0.6');
  });
});


// ─── Cancel ────────────────────────────────────────────────────────

describe('cancel', () => {
  it('removes a resting order from the book', () => {
    const submitted = engine.submit(limit('alice', 'BUY', '70000', '1'));
    const res = engine.cancel('BTC-USD', submitted.order.id);
    expect(res?.status).toBe('CANCELLED');

    const snap = engine.snapshot('BTC-USD')!;
    expect(snap.bids).toHaveLength(0);
  });

  it('returns null for unknown ids', () => {
    expect(engine.cancel('BTC-USD', 'nope')).toBeNull();
  });
});


// ─── Event emission ────────────────────────────────────────────────

describe('engine events', () => {
  it('emits ACCEPTED / TRADE / UPDATED for a matching flow', () => {
    const events: string[] = [];
    engine.on((e) => events.push(e.type));
    engine.submit(limit('s', 'SELL', '70000', '1'));
    engine.submit(limit('b', 'BUY',  '70000', '1'));

    // Seller is rested: ACCEPTED + UPDATED (the engine echoes the submit)
    // Buyer matches: ACCEPTED + TRADE + UPDATED (maker filled) + UPDATED (taker filled)
    expect(events).toContain('ORDER_ACCEPTED');
    expect(events).toContain('TRADE');
    expect(events).toContain('ORDER_UPDATED');
  });

  it('emits REJECTED for a validation failure', () => {
    const events: string[] = [];
    engine.on((e) => events.push(e.type));
    engine.submit(limit('x', 'BUY', '0', '1'));   // price = 0 rejected
    expect(events).toContain('ORDER_REJECTED');
  });
});


// ─── Numerical integrity ───────────────────────────────────────────

describe('numerical integrity', () => {
  it('handles decimals that trip floats (0.1 + 0.2 !== 0.3 trap)', () => {
    engine.submit(limit('s', 'SELL', '100', '0.1'));
    engine.submit(limit('s', 'SELL', '100', '0.2'));
    const res = engine.submit(limit('b', 'BUY', '100', '0.3'));

    expect(res.order.status).toBe('FILLED');
    expect(res.order.filled.toString()).toBe('0.3');
    expect(res.trades.reduce(
      (sum, t) => sum.plus(t.quantity),
      new Decimal(0),
    ).toString()).toBe('0.3');
  });

  it('handles very small quantities', () => {
    engine.submit(limit('s', 'SELL', '70000', '0.00000001'));   // 1 satoshi
    const res = engine.submit(limit('b', 'BUY', '70000', '0.00000001'));
    expect(res.order.status).toBe('FILLED');
  });

  it('handles very large prices + quantities', () => {
    engine.submit(limit('s', 'SELL', '1000000000', '10000'));
    const res = engine.submit(limit('b', 'BUY', '1000000000', '10000'));
    expect(res.order.status).toBe('FILLED');
  });
});
