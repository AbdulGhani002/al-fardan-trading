/**
 * In-process pub/sub hub.
 *
 * The `TradingEngine` fires events synchronously via `engine.on(...)`.
 * The WebSocket layer subscribes here and fans those events out to
 * connected clients. Keeping the hub separate from both makes it
 * trivial to swap a bus backend later (Redis pub/sub, NATS, etc.)
 * without touching the engine.
 */

import type { EngineEvent } from '../core/types.js';

export interface TopicSub {
  (event: BroadcastEvent): void;
}

export type BroadcastEvent =
  | { kind: 'engine'; event: EngineEvent }
  | { kind: 'book'; symbol: string; snapshot: unknown }
  | { kind: 'hello'; at: number };

export class EventHub {
  private readonly subs = new Set<TopicSub>();

  publish(event: BroadcastEvent): void {
    for (const s of this.subs) {
      try {
        s(event);
      } catch {
        // Broken subscriber shouldn't impact others; drop the error.
      }
    }
  }

  subscribe(fn: TopicSub): () => void {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }

  get size(): number {
    return this.subs.size;
  }
}
