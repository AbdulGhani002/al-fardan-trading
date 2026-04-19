/**
 * WebSocket fan-out.
 *
 *   /ws                 one socket per client; subscribes to all
 *                       engine events (trades, order updates,
 *                       accepted/rejected/cancelled)
 *
 * Auth: same JWT token as REST, provided as a query parameter on the
 * handshake URL (`?token=...`). Browsers can't set headers on a raw
 * WS upgrade, so the query param is the only portable option.
 *
 * Message shape (JSON):
 *   { type: 'HELLO',           at }
 *   { type: 'ENGINE_EVENT',    event }
 *   { type: 'BOOK_SNAPSHOT',   symbol, snapshot }
 *   { type: 'PONG',            at }
 */

import type { FastifyInstance } from 'fastify';
import type { TradingEngine } from '../core/engine.js';
import type { EventHub } from './hub.js';
import {
  serializeOrder,
  serializeSnapshot,
  serializeTrade,
} from './serialize.js';
import type { ApiConfig } from './config.js';
import { extractToken, verifyJwt } from './auth.js';
import type { EngineEvent } from '../core/types.js';

type OutgoingMessage =
  | { type: 'HELLO'; at: number }
  | { type: 'ENGINE_EVENT'; event: unknown }
  | { type: 'BOOK_SNAPSHOT'; symbol: string; snapshot: unknown }
  | { type: 'PONG'; at: number };

function serializeEngineEvent(e: EngineEvent): unknown {
  switch (e.type) {
    case 'ORDER_ACCEPTED':
    case 'ORDER_REJECTED':
    case 'ORDER_UPDATED':
    case 'ORDER_CANCELLED':
      return { type: e.type, order: serializeOrder(e.order) };
    case 'TRADE':
      return { type: e.type, trade: serializeTrade(e.trade) };
  }
}

export function registerWebSocket(
  app: FastifyInstance,
  engine: TradingEngine,
  hub: EventHub,
  cfg: ApiConfig,
): void {
  // Wire engine -> hub. One listener total, regardless of client count.
  engine.on((event) => {
    hub.publish({ kind: 'engine', event });
  });

  app.get('/ws', { websocket: true }, (conn, req) => {
    // Fastify + @fastify/websocket v11 gives us conn = WebSocket directly.
    const socket = conn as unknown as import('ws').WebSocket;

    if (!cfg.devNoAuth) {
      const token = extractToken(req);
      const payload = token ? verifyJwt(token, cfg.jwtSecret) : null;
      if (!payload) {
        safeSend(socket, { type: 'HELLO', at: Date.now() });
        socket.close(4401, 'unauthorized');
        return;
      }
    }

    safeSend(socket, { type: 'HELLO', at: Date.now() });

    // Push snapshots for any existing symbols right away so the
    // client doesn't have to poll /book for initial state.
    for (const symbol of engine.listSymbols()) {
      const snap = engine.snapshot(symbol);
      if (snap) {
        safeSend(socket, {
          type: 'BOOK_SNAPSHOT',
          symbol,
          snapshot: serializeSnapshot(snap),
        });
      }
    }

    const unsub = hub.subscribe((e) => {
      if (e.kind === 'engine') {
        safeSend(socket, {
          type: 'ENGINE_EVENT',
          event: serializeEngineEvent(e.event),
        });
        // Piggyback a fresh book snapshot whenever trades or order
        // state changes — cheap, keeps every client's view coherent
        // without them asking.
        const sym =
          e.event.type === 'TRADE'
            ? e.event.trade.symbol
            : e.event.order.symbol;
        const snap = engine.snapshot(sym);
        if (snap) {
          safeSend(socket, {
            type: 'BOOK_SNAPSHOT',
            symbol: sym,
            snapshot: serializeSnapshot(snap),
          });
        }
      }
    });

    const heartbeat = setInterval(() => {
      try {
        if (socket.readyState === socket.OPEN) socket.ping();
      } catch {
        // ignore
      }
    }, cfg.wsHeartbeatMs);

    socket.on('message', (raw: Buffer) => {
      try {
        const parsed = JSON.parse(raw.toString()) as { type?: string };
        if (parsed.type === 'PING') {
          safeSend(socket, { type: 'PONG', at: Date.now() });
        }
      } catch {
        // bad frame — drop
      }
    });

    socket.on('close', () => {
      unsub();
      clearInterval(heartbeat);
    });
  });
}

function safeSend(socket: import('ws').WebSocket, msg: OutgoingMessage): void {
  try {
    if (socket.readyState === socket.OPEN) {
      socket.send(JSON.stringify(msg));
    }
  } catch {
    // ignore — the client is about to close anyway
  }
}
