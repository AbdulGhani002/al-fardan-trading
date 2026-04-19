/**
 * Fastify server entry point.
 *
 * Boots one `TradingEngine`, exposes REST + WebSocket, and hands the
 * process's SIGINT/SIGTERM to a graceful shutdown.
 *
 * Run directly: `npm run api` (after `npm run build`).
 */

import Fastify from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import { TradingEngine } from '../core/engine.js';
import { loadConfig } from './config.js';
import { buildAuthHook } from './auth.js';
import { registerRoutes } from './routes.js';
import { registerWebSocket } from './ws.js';
import { EventHub } from './hub.js';

export async function createServer() {
  const config = loadConfig();
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? 'info',
      ...(process.stdout.isTTY && {
        transport: {
          target: 'pino-pretty',
          options: { colorize: true, translateTime: 'HH:MM:ss.l' },
        },
      }),
    },
    trustProxy: true,
  });

  await app.register(cors, {
    origin: config.corsOrigins.includes('*')
      ? true
      : (origin, cb) => {
          // Allow server-to-server (no Origin header) + allow-listed origins.
          if (!origin || config.corsOrigins.includes(origin)) return cb(null, true);
          cb(new Error('origin not allowed'), false);
        },
    credentials: true,
  });

  await app.register(websocket, {
    options: {
      maxPayload: 1 * 1024 * 1024, // 1 MB frames are plenty for trading traffic
    },
  });

  const engine = new TradingEngine({ stpPolicy: config.stpPolicy });
  const hub = new EventHub();

  const authHook = buildAuthHook(config.jwtSecret, config.devNoAuth);
  registerRoutes(app, engine, { authHook });
  registerWebSocket(app, engine, hub, config);

  return { app, engine, hub, config };
}

async function main() {
  const { app, config } = await createServer();
  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (err) {
    app.log.error({ err }, 'server failed to start');
    process.exit(1);
  }

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'shutting down');
    try {
      await app.close();
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, 'shutdown error');
      process.exit(1);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

// Only run when invoked directly, not when imported for tests.
const entry = process.argv[1] ?? '';
if (entry.endsWith('server.js') || entry.endsWith('server.ts')) {
  void main();
}
