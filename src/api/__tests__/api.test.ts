/**
 * API smoke tests — boot the server in dev-no-auth mode and hit
 * every endpoint. Exercises the full stack: Fastify -> routes ->
 * TS wrapper -> NAPI -> Rust core.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import jwt from 'jsonwebtoken';
import WebSocket from 'ws';
import { createServer } from '../server.js';
import type { TradingEngine } from '../../core/engine.js';

const TEST_SECRET = 'test-secret-only-for-vitest';

async function fetchJson(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; body: any }> {
  const res = await fetch(url, init);
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

let app: FastifyInstance;
let engine: TradingEngine;
let baseUrl: string;

function token(userId: string, role: 'user' | 'admin' = 'user'): string {
  return jwt.sign({ userId, email: `${userId}@test.local`, role }, TEST_SECRET);
}

beforeAll(async () => {
  process.env.JWT_SECRET = TEST_SECRET;
  process.env.PORT = '0'; // let OS pick
  process.env.HOST = '127.0.0.1';
  process.env.STP_POLICY = 'REJECT_TAKER';
  process.env.LOG_LEVEL = 'silent';
  process.env.CORS_ORIGINS = '*';

  const srv = await createServer();
  app = srv.app;
  engine = srv.engine;
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('no address');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await app.close();
});

describe('health', () => {
  it('is unauthenticated and returns ok', async () => {
    const { status, body } = await fetchJson(`${baseUrl}/health`);
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
  });
});

describe('auth', () => {
  it('rejects requests without a token', async () => {
    const res = await fetch(`${baseUrl}/symbols`);
    expect(res.status).toBe(401);
  });

  it('rejects invalid tokens', async () => {
    const res = await fetch(`${baseUrl}/symbols`, {
      headers: { authorization: 'Bearer not-a-real-token' },
    });
    expect(res.status).toBe(401);
  });

  it('accepts a valid token', async () => {
    const res = await fetch(`${baseUrl}/symbols`, {
      headers: { authorization: `Bearer ${token('alice')}` },
    });
    expect(res.status).toBe(200);
  });
});

describe('orders', () => {
  it('rejects malformed submit body', async () => {
    const res = await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token('alice')}`,
      },
      body: JSON.stringify({ symbol: 'BTC-USD' }),
    });
    expect(res.status).toBe(400);
  });

  it('submits a resting LIMIT order and shows up in /book', async () => {
    const { status, body } = await fetchJson(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token('alice')}`,
      },
      body: JSON.stringify({
        symbol: 'API-BTC',
        side: 'BUY',
        type: 'LIMIT',
        tif: 'GTC',
        price: '70000',
        quantity: '1',
      }),
    });
    expect(status).toBe(200);
    expect(body.order.status).toBe('OPEN');

    const book = await fetchJson(`${baseUrl}/book/API-BTC`, {
      headers: { authorization: `Bearer ${token('alice')}` },
    });
    expect(book.body.bids).toHaveLength(1);
    expect(book.body.bids[0].price).toBe('70000');
  });

  it('matches two crossing orders and returns a trade', async () => {
    await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token('maker')}`,
      },
      body: JSON.stringify({
        symbol: 'API-ETH',
        side: 'SELL',
        type: 'LIMIT',
        tif: 'GTC',
        price: '3500',
        quantity: '2',
      }),
    });

    const { body } = await fetchJson(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token('taker')}`,
      },
      body: JSON.stringify({
        symbol: 'API-ETH',
        side: 'BUY',
        type: 'LIMIT',
        tif: 'IOC',
        price: '3500',
        quantity: '2',
      }),
    });
    expect(body.order.status).toBe('FILLED');
    expect(body.trades).toHaveLength(1);
    expect(body.trades[0].price).toBe('3500');
    expect(body.trades[0].quantity).toBe('2');
  });

  it('cancels only own order unless admin', async () => {
    const submitted = await fetchJson(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token('alice')}`,
      },
      body: JSON.stringify({
        symbol: 'API-CANCEL',
        side: 'BUY',
        type: 'LIMIT',
        tif: 'GTC',
        price: '100',
        quantity: '1',
      }),
    });
    const orderId = submitted.body.order.id;

    // Someone else can't cancel
    const forbidden = await fetchJson(`${baseUrl}/orders/API-CANCEL/${orderId}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${token('mallory')}` },
    });
    expect(forbidden.status).toBe(403);

    // Owner can
    const ok = await fetchJson(`${baseUrl}/orders/API-CANCEL/${orderId}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${token('alice')}` },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('CANCELLED');
  });
});

describe('trade history & my orders', () => {
  it('GET /trades/:symbol returns the latest trades after matching', async () => {
    await fetchJson(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token('maker2')}`,
      },
      body: JSON.stringify({
        symbol: 'HIST-BTC',
        side: 'SELL',
        type: 'LIMIT',
        tif: 'GTC',
        price: '100',
        quantity: '1',
      }),
    });
    await fetchJson(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token('taker2')}`,
      },
      body: JSON.stringify({
        symbol: 'HIST-BTC',
        side: 'BUY',
        type: 'LIMIT',
        tif: 'IOC',
        price: '100',
        quantity: '1',
      }),
    });
    const { status, body } = await fetchJson(`${baseUrl}/trades/HIST-BTC`, {
      headers: { authorization: `Bearer ${token('anyone')}` },
    });
    expect(status).toBe(200);
    expect(body.trades).toHaveLength(1);
    expect(body.trades[0].price).toBe('100');
  });

  it('GET /orders/mine returns only caller\'s open orders', async () => {
    await fetchJson(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token('mineuser')}`,
      },
      body: JSON.stringify({
        symbol: 'MINE-ETH',
        side: 'BUY',
        type: 'LIMIT',
        tif: 'GTC',
        price: '1',
        quantity: '1',
      }),
    });
    const { body } = await fetchJson(`${baseUrl}/orders/mine`, {
      headers: { authorization: `Bearer ${token('mineuser')}` },
    });
    expect(body.orders.length).toBeGreaterThan(0);
    expect(body.orders.every((o: { userId: string }) => o.userId === 'mineuser')).toBe(true);
  });
});

describe('admin endpoints', () => {
  it('refuses GET /admin/orders to non-admin', async () => {
    const { status } = await fetchJson(`${baseUrl}/admin/orders`, {
      headers: { authorization: `Bearer ${token('alice')}` },
    });
    expect(status).toBe(403);
  });

  it('GET /admin/stats returns engine + store stats for admin', async () => {
    const { status, body } = await fetchJson(`${baseUrl}/admin/stats`, {
      headers: { authorization: `Bearer ${token('root', 'admin')}` },
    });
    expect(status).toBe(200);
    expect(body.engine).toBeDefined();
    expect(body.store).toBeDefined();
    expect(Array.isArray(body.engine.symbols)).toBe(true);
  });
});

describe('websocket', () => {
  it('streams an engine event and a book snapshot after a submit', async () => {
    const wsUrl = baseUrl.replace(/^http/, 'ws') + `/ws?token=${token('wsbob')}`;
    const ws = new WebSocket(wsUrl);
    const messages: Array<{ type: string; [k: string]: unknown }> = [];

    // Attach handlers BEFORE waiting on open — otherwise HELLO races past us.
    ws.on('message', (raw) => {
      const parsed = JSON.parse(raw.toString());
      messages.push(parsed);
    });
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve());
      ws.on('error', reject);
    });

    // Fire a submit via REST; WS should observe the event.
    await fetch(`${baseUrl}/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token('wsbob')}`,
      },
      body: JSON.stringify({
        symbol: 'WS-TEST',
        side: 'SELL',
        type: 'LIMIT',
        tif: 'GTC',
        price: '5000',
        quantity: '1',
      }),
    });

    // Give the ws a moment to deliver.
    await new Promise((r) => setTimeout(r, 200));

    expect(messages.some((m) => m.type === 'HELLO')).toBe(true);
    expect(messages.some((m) => m.type === 'ENGINE_EVENT')).toBe(true);
    expect(messages.some((m) => m.type === 'BOOK_SNAPSHOT')).toBe(true);

    ws.close();
    // verify engine state directly too
    const orders = engine.totalRestingOrders();
    expect(orders).toBeGreaterThan(0);
  });
});
