/**
 * JWT authentication — shared secret with the CRM.
 *
 * The CRM signs tokens with `{ userId, email, role }` using HS256. We
 * verify with the same `JWT_SECRET` so the same login session works
 * against both services — users open the CRM dashboard, and the
 * "/dashboard/trade" page reuses their existing token to reach this
 * API.
 */

import jwt from 'jsonwebtoken';
import type { FastifyRequest, FastifyReply } from 'fastify';

export interface AuthPayload {
  readonly userId: string;
  readonly email: string;
  readonly role: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthPayload;
  }
}

export function verifyJwt(token: string, secret: string): AuthPayload | null {
  try {
    const decoded = jwt.verify(token, secret) as Partial<AuthPayload>;
    if (!decoded.userId || !decoded.email || !decoded.role) return null;
    return {
      userId: decoded.userId,
      email: decoded.email,
      role: decoded.role,
    };
  } catch {
    return null;
  }
}

/** Extract Bearer token from `Authorization` header, or `?token=` query
 * (WebSocket clients can't set headers on the handshake in browsers —
 * the query-param path is the escape hatch for them). */
export function extractToken(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) {
    return header.slice(7).trim();
  }
  const q = (req.query ?? {}) as Record<string, unknown>;
  if (typeof q['token'] === 'string' && q['token']) {
    return q['token'];
  }
  return null;
}

export function buildAuthHook(jwtSecret: string, devNoAuth: boolean) {
  return async function authHook(req: FastifyRequest, reply: FastifyReply) {
    if (devNoAuth) {
      // Dev-mode: pretend the caller is an admin user. Never enable in prod.
      req.auth = { userId: 'dev', email: 'dev@local', role: 'admin' };
      return;
    }
    const token = extractToken(req);
    if (!token) {
      reply.code(401).send({ error: 'missing_token' });
      return reply;
    }
    const payload = verifyJwt(token, jwtSecret);
    if (!payload) {
      reply.code(401).send({ error: 'invalid_token' });
      return reply;
    }
    req.auth = payload;
    return;
  };
}
