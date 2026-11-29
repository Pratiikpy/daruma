// The event stream's bus: consecutive sequence numbers, replay of what a reconnecting client missed, a reset when it
// missed more than is kept, and a subscriber that fails is dropped without stopping the others.
import { describe, expect, it } from "vitest";
import { EventBus, frame, parseId, type BusEvent } from "../../src/server/bus";

describe("the event bus", () => {
  it("numbers events from 1 and replays everything after a client's last one before anything new", () => {
    const bus = new EventBus(10);
    for (let i = 0; i < 4; i++) bus.publish("card", { n: i });
    const got: BusEvent[] = [];
    const stop = bus.subscribe((e) => got.push(e), 2);
    bus.publish("card", { n: 4 });
    stop();
    bus.publish("card", { n: 5 });
    expect(got.map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(bus.head()).toBe(6);
  });
  it("tells a client that missed more than is kept to start from the current state", () => {
    const bus = new EventBus(3);
    for (let i = 0; i < 8; i++) bus.publish("card", { n: i });
    const got: BusEvent[] = [];
    bus.subscribe((e) => got.push(e), 2);
    expect(got[0]).toMatchObject({ type: "reset", data: { oldestKept: 6, asked: 2 } });
    expect(got.slice(1).map((e) => e.seq)).toEqual([6, 7, 8]);
    // a client exactly at the edge loses nothing, so it gets no reset
    const edge: BusEvent[] = [];
    bus.subscribe((e) => edge.push(e), 5);
    expect(edge.map((e) => e.type)).toEqual(["card", "card", "card"]);
  });
  it("keeps the latest of each type and drops a subscriber that throws", () => {
    const bus = new EventBus();
    bus.publish("card", { n: 1 });
    bus.publish("card.error", { message: "x" });
    expect(bus.latest("card")?.data).toEqual({ n: 1 });
    const seen: number[] = [];
    bus.subscribe(() => {
      throw new Error("closed");
    });
    bus.subscribe((e) => seen.push(e.seq));
    bus.publish("card", { n: 2 });
    bus.publish("card", { n: 3 });
    expect(seen).toEqual([1, 2, 3, 4]);
  });
  it("writes a frame with the id, the type and big numbers as strings", () => {
    expect(frame({ seq: 7, type: "card", data: { equity: 10n ** 20n }, at: 0 }, "ab12")).toBe(
      'id: ab12.7\nevent: card\ndata: {"equity":"100000000000000000000"}\n\n',
    );
  });
  it("resets a client that comes back to a restarted server, whose numbers start again at 1", () => {
    const before = new EventBus(10, "old");
    for (let i = 0; i < 9; i++) before.publish("card", { n: i });
    const after = new EventBus(10, "new");
    after.publish("card", { n: 100 });
    const got: BusEvent[] = [];
    after.subscribe((e) => got.push(e), 9, "old");
    expect(got.map((e) => [e.type, e.seq])).toEqual([
      ["reset", 0],
      ["card", 1],
    ]);
    expect(got[0]?.data).toEqual({ epoch: "new", was: "old" });
    // the same server: no reset, only what was missed
    const same: BusEvent[] = [];
    after.subscribe((e) => same.push(e), 1, "new");
    expect(same).toEqual([]);
  });
  it("reads event ids with or without an epoch, and refuses anything else", () => {
    expect(parseId("ab12.7")).toEqual({ epoch: "ab12", seq: 7 });
    expect(parseId("42")).toEqual({ epoch: null, seq: 42 });
    expect(parseId("x;drop")).toEqual({ epoch: null, seq: 0 });
    expect(parseId(null)).toEqual({ epoch: null, seq: 0 });
  });
});
