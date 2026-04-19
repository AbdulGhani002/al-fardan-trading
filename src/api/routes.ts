/**
 * REST endpoints.
 *
 * Every route is JWT-protected — the pre-handler attached in
 * `server.ts` populates `req.auth` before these run. We never trust
 * the `userId` in the body; orders are always attributed to
 * `req.auth.userId`.
 *
 *   POST   /orders                         submit a new order
 *   DELETE /orders/:symbol/:id             cancel a resting order
 *   GET    /orders/:symbol/:id             look up an order by id
 *   GET    /orders/mine                    caller's orders (open/terminal/all)
 *   GET    /book/:symbol                   top-of-book snapshot
 *   GET    /trades/:symbol                 recent trade tape (ring buffer)
 *   GET    /symbols                        list known symbols
 *   GET    /admin/orders                   all orders (admin only)
 *   GET    /admin/stats                    engine + store stats (admin only)
 *   GET    /health                         liveness (unauth)
 */

import Decimal from 'decimal.js';
import type { FastifyInstance } from 'fastify';
import type { TradingEngine } from '../core/engine.js';
import type { SubmitParams } from '../core/engine.js';
import type { ObservabilityStore } from './store.js';
import {
  serializeMatchResult,
  serializeOrder,
  serializeSnapshot,
} from './serialize.js';

interface SubmitBody {
  symbol?: unknown;
  side?: unknown;
  type?: unknown;
  tif?: unknown;
  price?: unknown;
  quantity?: unknown;
  orderId?: unknown;
}

const VALID_SIDE = new Set(['BUY', 'SELL']);
const VALID_TYPE = new Set(['LIMIT', 'MARKET']);
const VALID_TIF = new Set(['GTC', 'IOC', 'FOK']);

function badRequest(msg: string): { error: string; message: string } {
  return { error: 'bad_request', message: msg };
}

export function registerRoutes(
  app: FastifyInstance,
  engine: TradingEngine,
  store: ObservabilityStore,
  opts: { authHook: (req: any, reply: any) => Promise<unknown> },
): void {
  // ─── Health (unauth) ──────────────────────────────────────────
  app.get('/health', async () => ({
    ok: true,
    symbols: engine.listSymbols().length,
    restingOrders: engine.totalRestingOrders(),
    uptimeSeconds: Math.floor(process.uptime()),
  }));

  // ─── Authenticated routes below ───────────────────────────────
  app.register(async (auth) => {
    auth.addHook('preHandler', opts.authHook);

    // POST /orders
    auth.post('/orders', async (req, reply) => {
      const body = (req.body ?? {}) as SubmitBody;

      if (typeof body.symbol !== 'string' || !body.symbol) {
        return reply.code(400).send(badRequest('symbol required'));
      }
      if (typeof body.side !== 'string' || !VALID_SIDE.has(body.side)) {
        return reply.code(400).send(badRequest('side must be BUY or SELL'));
      }
      if (typeof body.type !== 'string' || !VALID_TYPE.has(body.type)) {
        return reply.code(400).send(badRequest('type must be LIMIT or MARKET'));
      }
      if (typeof body.tif !== 'string' || !VALID_TIF.has(body.tif)) {
        return reply.code(400).send(badRequest('tif must be GTC, IOC, or FOK'));
      }
      if (typeof body.quantity !== 'string' && typeof body.quantity !== 'number') {
        return reply.code(400).send(badRequest('quantity must be a string or number'));
      }
      let quantity: Decimal;
      try {
        quantity = new Decimal(body.quantity as Decimal.Value);
      } catch {
        return reply.code(400).send(badRequest('invalid quantity'));
      }
      if (!quantity.isFinite() || quantity.lte(0)) {
        return reply.code(400).send(badRequest('quantity must be > 0'));
      }

      let price: Decimal | null = null;
      if (body.type === 'LIMIT') {
        if (typeof body.price !== 'string' && typeof body.price !== 'number') {
          return reply.code(400).send(badRequest('price required for LIMIT'));
        }
        try {
          price = new Decimal(body.price as Decimal.Value);
        } catch {
          return reply.code(400).send(badRequest('invalid price'));
        }
        if (!price.isFinite() || price.lte(0)) {
          return reply.code(400).send(badRequest('price must be > 0'));
        }
      }

      const params: SubmitParams = {
        userId: req.auth!.userId,
        symbol: body.symbol,
        side: body.side as 'BUY' | 'SELL',
        type: body.type as 'LIMIT' | 'MARKET',
        tif: body.tif as 'GTC' | 'IOC' | 'FOK',
        quantity,
        ...(price != null && { price }),
        ...(typeof body.orderId === 'string' && body.orderId
          ? { orderId: body.orderId }
          : {}),
      };

      const result = engine.submit(params);
      return reply.code(result.order.status === 'REJECTED' ? 422 : 200)
        .send(serializeMatchResult(result));
    });

    // DELETE /orders/:symbol/:id
    auth.delete<{ Params: { symbol: string; id: string } }>(
      '/orders/:symbol/:id',
      async (req, reply) => {
        const { symbol, id } = req.params;
        const existing = engine.getOrder(symbol, id);
        if (!existing) {
          return reply.code(404).send({ error: 'not_found' });
        }
        // Users can only cancel their own orders; admins can cancel anything.
        if (req.auth!.role !== 'admin' && existing.userId !== req.auth!.userId) {
          return reply.code(403).send({ error: 'forbidden' });
        }
        const cancelled = engine.cancel(symbol, id, 'user cancelled');
        if (!cancelled) {
          return reply.code(404).send({ error: 'not_found' });
        }
        return reply.send(serializeOrder(cancelled));
      },
    );

    // GET /orders/:symbol/:id
    auth.get<{ Params: { symbol: string; id: string } }>(
      '/orders/:symbol/:id',
      async (req, reply) => {
        const { symbol, id } = req.params;
        const order = engine.getOrder(symbol, id);
        if (!order) return reply.code(404).send({ error: 'not_found' });
        if (req.auth!.role !== 'admin' && order.userId !== req.auth!.userId) {
          return reply.code(403).send({ error: 'forbidden' });
        }
        return reply.send(serializeOrder(order));
      },
    );

    // GET /book/:symbol
    auth.get<{ Params: { symbol: string }; Querystring: { depth?: string } }>(
      '/book/:symbol',
      async (req, reply) => {
        const depth = req.query.depth ? Math.min(Math.max(Number(req.query.depth), 1), 200) : 20;
        const snap = engine.snapshot(req.params.symbol, depth);
        if (!snap) {
          return reply.send({
            symbol: req.params.symbol,
            bids: [],
            asks: [],
            sequence: 0,
          });
        }
        return reply.send(serializeSnapshot(snap));
      },
    );

    // GET /symbols
    auth.get('/symbols', async () => ({ symbols: engine.listSymbols() }));

    // GET /orders/mine — caller's orders (default: open only).
    // `status` query: 'open' | 'terminal' | 'all' (default: 'open')
    auth.get<{ Querystring: { status?: string; limit?: string } }>(
      '/orders/mine',
      async (req) => {
        const status = normaliseStatus(req.query.status);
        const limit = Number(req.query.limit ?? 200);
        const orders = store.ordersForUser(req.auth!.userId, { status, limit });
        return { orders };
      },
    );

    // GET /trades/:symbol — recent trade tape.
    auth.get<{ Params: { symbol: string }; Querystring: { limit?: string } }>(
      '/trades/:symbol',
      async (req) => {
        const limit = Number(req.query.limit ?? 50);
        const trades = store.recentTrades(req.params.symbol, limit);
        return { symbol: req.params.symbol, trades };
      },
    );

    // ─── Admin-only ─────────────────────────────────────────────
    auth.get<{ Querystring: { status?: string; limit?: string } }>(
      '/admin/orders',
      async (req, reply) => {
        if (req.auth!.role !== 'admin') {
          return reply.code(403).send({ error: 'admin_only' });
        }
        const status = normaliseStatus(req.query.status);
        const limit = Number(req.query.limit ?? 200);
        return { orders: store.allOrders({ status, limit }) };
      },
    );

    auth.get('/admin/stats', async (req, reply) => {
      if (req.auth!.role !== 'admin') {
        return reply.code(403).send({ error: 'admin_only' });
      }
      return {
        engine: {
          symbols: engine.listSymbols(),
          restingOrders: engine.totalRestingOrders(),
        },
        store: store.stats(),
        uptimeSeconds: Math.floor(process.uptime()),
      };
    });
  });
}

function normaliseStatus(raw: unknown): 'open' | 'terminal' | 'all' {
  if (raw === 'terminal' || raw === 'all') return raw;
  return 'open';
}
