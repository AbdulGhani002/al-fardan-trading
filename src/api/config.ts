/**
 * Env-driven runtime config.
 *
 * All values have sensible dev defaults but every production deploy
 * MUST set `JWT_SECRET` explicitly — otherwise tokens from the CRM
 * won't validate. We fail fast on that one at boot time.
 */

export interface ApiConfig {
  readonly host: string;
  readonly port: number;
  /** Shared JWT secret — MUST match the CRM's `JWT_SECRET`. */
  readonly jwtSecret: string;
  /** CORS origins. Comma-separated in env; `*` to allow any. */
  readonly corsOrigins: readonly string[];
  /** STP policy applied to every order that arrives. */
  readonly stpPolicy: 'REJECT_TAKER' | 'CANCEL_MAKER' | 'DECREMENT';
  /** WebSocket heartbeat interval in ms. */
  readonly wsHeartbeatMs: number;
  /** Disable auth entirely (dev-only escape hatch). */
  readonly devNoAuth: boolean;
}

export function loadConfig(): ApiConfig {
  const env = process.env;
  const jwtSecret = env.JWT_SECRET ?? '';
  const devNoAuth = env.DEV_NO_AUTH === '1';

  if (!devNoAuth && !jwtSecret) {
    throw new Error(
      'JWT_SECRET is required. Set it to match the CRM, or set DEV_NO_AUTH=1 for local testing.',
    );
  }

  const stp = (env.STP_POLICY ?? 'REJECT_TAKER') as ApiConfig['stpPolicy'];
  if (!['REJECT_TAKER', 'CANCEL_MAKER', 'DECREMENT'].includes(stp)) {
    throw new Error(`Invalid STP_POLICY: ${stp}`);
  }

  const corsRaw = env.CORS_ORIGINS ?? 'http://localhost:3000';
  const corsOrigins = corsRaw.split(',').map((s) => s.trim()).filter(Boolean);

  return {
    host: env.HOST ?? '0.0.0.0',
    port: Number(env.PORT ?? 4010),
    jwtSecret,
    corsOrigins,
    stpPolicy: stp,
    wsHeartbeatMs: Number(env.WS_HEARTBEAT_MS ?? 30000),
    devNoAuth,
  };
}
