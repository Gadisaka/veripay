import net from 'net';
import { NextFunction, Request, RequestHandler, Response } from 'express';
import logger from '../utils/logger';

/**
 * Keeps the app available only while a VPS is running.
 *
 * The app opens a TCP connection to VPS_GATE_HOST:VPS_GATE_PORT every few
 * seconds. Any open port proves the machine is up; the default is SSH (22),
 * which needs nothing installed on the VPS. While the check is failing,
 * every request except GET /health is answered with 503.
 *
 *   VPS_GATE_HOST        address to check. Unset = the gate is off.
 *   VPS_GATE_PORT        TCP port (default 22).
 *   VPS_GATE_MODE        "report" (default when a host is set) only records the
 *                        state in /health and the log; "enforce" blocks requests.
 *   VPS_GATE_INTERVAL_MS seconds between checks (default 5000).
 *   VPS_GATE_TIMEOUT_MS  per-check timeout (default 2000).
 *   VPS_GATE_FAILURES    consecutive failures before the VPS counts as down (default 2).
 *
 * Fail-closed: in "enforce" mode the app is blocked until the first successful
 * check, and again if checks stop running.
 */

export type VpsGateMode = 'off' | 'report' | 'enforce';
export type VpsState = 'up' | 'down' | 'unknown';

export interface VpsGateConfig {
  host?: string;
  port: number;
  mode: VpsGateMode;
  intervalMs: number;
  timeoutMs: number;
  failureThreshold: number;
}

export interface VpsGate {
  middleware: RequestHandler;
  /** "up" / "down" / "unknown", or null when the gate is off. */
  status(): VpsState | null;
  mode: VpsGateMode;
  start(): void;
  stop(): void;
}

function toInt(value: string | undefined, fallback: number, min: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

export function readVpsGateConfig(env: NodeJS.ProcessEnv = process.env): VpsGateConfig {
  const host = env.VPS_GATE_HOST?.trim() || undefined;
  const rawMode = (env.VPS_GATE_MODE ?? '').trim().toLowerCase();
  // A typo must never silently enforce (or disable) the gate.
  const mode: VpsGateMode = !host ? 'off' : rawMode === 'enforce' ? 'enforce' : 'report';

  return {
    host,
    port: toInt(env.VPS_GATE_PORT, 22, 1),
    mode,
    intervalMs: toInt(env.VPS_GATE_INTERVAL_MS, 5000, 500),
    timeoutMs: toInt(env.VPS_GATE_TIMEOUT_MS, 2000, 200),
    failureThreshold: toInt(env.VPS_GATE_FAILURES, 2, 1),
  };
}

function probe(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

export function createVpsGate(config: VpsGateConfig = readVpsGateConfig()): VpsGate {
  let state: VpsState = 'unknown';
  let failures = 0;
  let lastCheckAt = 0;
  let timer: NodeJS.Timeout | null = null;
  let running = false;

  const enabled = config.mode !== 'off' && Boolean(config.host);

  async function check(): Promise<void> {
    if (!config.host || running) return;
    running = true;
    try {
      const ok = await probe(config.host, config.port, config.timeoutMs);
      lastCheckAt = Date.now();
      const before = state;

      if (ok) {
        failures = 0;
        state = 'up';
      } else {
        failures += 1;
        if (failures >= config.failureThreshold) state = 'down';
      }

      if (state !== before) {
        logger.warn(`VPS gate: VPS is now ${state} (mode: ${config.mode})`);
      }
    } finally {
      running = false;
    }
  }

  function currentState(): VpsState {
    // Checks that stop running must not leave a stale "up" in place.
    if (state === 'up' && Date.now() - lastCheckAt > config.intervalMs * 4 + config.timeoutMs) {
      return 'down';
    }
    return state;
  }

  const middleware: RequestHandler = (req: Request, res: Response, next: NextFunction): void => {
    if (!enabled || config.mode !== 'enforce') return next();

    // The platform's health probe must keep working, or it would restart the app in a loop.
    if (req.method === 'GET' && req.path === '/health') return next();

    if (currentState() === 'up') return next();

    res.setHeader('Retry-After', '10');
    res.setHeader('Cache-Control', 'no-store');
    // Deliberately generic: callers see an ordinary server error, not the reason.
    res.status(503).type('text/plain').send('Server error');
  };

  return {
    middleware,
    mode: enabled ? config.mode : 'off',
    status: () => (enabled ? currentState() : null),
    start() {
      if (!enabled || timer) return;
      logger.info(`VPS gate: ${config.mode} mode, checking ${config.host}:${config.port} every ${config.intervalMs}ms`);
      void check();
      timer = setInterval(() => void check(), config.intervalMs);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
