import type { EventEnvelope } from "./types.ts";

type Listener = (event: EventEnvelope) => void;

interface Subscription {
  gameId?: string;
  listener: Listener;
}

export class GameEventBus {
  private sequence = 0;
  private readonly subscriptions = new Set<Subscription>();

  currentSequence(): number {
    return this.sequence;
  }

  publish<T>(
    event: Omit<EventEnvelope<T>, "sequence" | "timestamp">,
  ): EventEnvelope<T> {
    const envelope: EventEnvelope<T> = {
      ...event,
      sequence: ++this.sequence,
      timestamp: new Date().toISOString(),
    };
    for (const subscription of this.subscriptions) {
      if (
        subscription.gameId === undefined ||
        subscription.gameId === envelope.gameId
      ) {
        subscription.listener(envelope as EventEnvelope);
      }
    }
    return envelope;
  }

  subscribe(listener: Listener, gameId?: string): () => void {
    const subscription: Subscription = { listener, ...(gameId ? { gameId } : {}) };
    this.subscriptions.add(subscription);
    return () => this.subscriptions.delete(subscription);
  }
}
