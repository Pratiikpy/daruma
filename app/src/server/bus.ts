/**
 * The app's event bus (BUILD-MAP "Event stream"): every event carries a sequence number, the last 500 are kept, and a
 * client that reconnects with `Last-Event-ID` receives everything it missed, in order, before anything new.
 *
 * The shape is Vibe-Trading's `EventBus` (`agent/src/session/events.py`), rebuilt in TypeScript with three changes:
 * ids are consecutive sequence numbers rather than random ids, so a client can see a gap; a client asking for events
 * older than the buffer is told so (`reset`) and given the current state instead of a silent partial history; and each
 * bus has an epoch, so a client that comes back to a restarted server (whose numbers start again at 1) is reset too,
 * instead of discarding every new event as one it already had. An event's id on the wire is `epoch.seq`.
 */

export interface BusEvent {
  readonly seq: number;
  readonly type: string;
  readonly data: unknown;
  readonly at: number;
}

export type Delivery = (e: BusEvent) => void;

export class EventBus {
  private readonly buffer: BusEvent[] = [];
  private readonly subscribers = new Set<Delivery>();
  private next = 1;

  constructor(
    private readonly capacity = 500,
    readonly epoch: string = Math.random().toString(36).slice(2, 10),
  ) {}

  /** Publish one event to every subscriber, in order. */
  publish(type: string, data: unknown, at = Date.now()): BusEvent {
    const e: BusEvent = { seq: this.next++, type, data, at };
    this.buffer.push(e);
    if (this.buffer.length > this.capacity) this.buffer.splice(0, this.buffer.length - this.capacity);
    for (const s of [...this.subscribers]) {
      try {
        s(e);
      } catch {
        this.subscribers.delete(s); // a subscriber that throws is gone (its connection closed)
      }
    }
    return e;
  }

  /** The newest sequence number published, or 0. */
  head(): number {
    return this.next - 1;
  }

  /**
   * Subscribe after `after`: the missed events are delivered first, synchronously, then every new one. When `after` is
   * older than the buffer, the replay starts with a `reset` event naming the oldest kept sequence number, so the client
   * knows to treat the next state event as a fresh start. Returns the unsubscribe function.
   */
  subscribe(deliver: Delivery, after = 0, epoch: string | null = null): () => void {
    const oldest = this.buffer[0]?.seq ?? this.next;
    const otherServer = epoch !== null && epoch !== this.epoch;
    if (otherServer) after = 0;
    try {
      if (otherServer) {
        deliver({ seq: 0, type: "reset", data: { epoch: this.epoch, was: epoch }, at: Date.now() });
      } else if (after > 0 && after < oldest - 1) {
        deliver({ seq: 0, type: "reset", data: { oldestKept: oldest, asked: after }, at: Date.now() });
      }
      for (const e of this.buffer) if (e.seq > after) deliver(e);
    } catch {
      return () => undefined; // the connection closed during its replay: nothing to subscribe
    }
    this.subscribers.add(deliver);
    return () => this.subscribers.delete(deliver);
  }

  /** The latest event of a type, if one is still kept: what a new client is shown first. */
  latest(type: string): BusEvent | undefined {
    for (let i = this.buffer.length - 1; i >= 0; i--) if (this.buffer[i]?.type === type) return this.buffer[i];
    return undefined;
  }
}

/** One SSE frame for an event: `id` (`epoch.seq`), `event`, `data`. */
export function frame(e: BusEvent, epoch: string): string {
  const data = JSON.stringify(e.data, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
  return `id: ${epoch}.${e.seq}\nevent: ${e.type}\ndata: ${data}\n\n`;
}

/** An event id from the wire (`epoch.seq`, or a bare number): its epoch and sequence number. */
export function parseId(raw: string | null): { epoch: string | null; seq: number } {
  const m = /^(?:([a-z0-9]{1,16})\.)?([0-9]{1,15})$/.exec(raw ?? "");
  return m ? { epoch: m[1] ?? null, seq: Number(m[2]) } : { epoch: null, seq: 0 };
}
