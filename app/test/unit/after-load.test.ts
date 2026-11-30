// The live stream and the panels' first fetches wait for the page's load (F4), and can be cancelled before it.
import { afterEach, describe, expect, it, vi } from "vitest";
import { afterLoad } from "../../src/client/afterLoad";

function page(readyState: "loading" | "complete") {
  const listeners = new Map<string, () => void>();
  vi.stubGlobal("document", { readyState });
  vi.stubGlobal("window", {
    addEventListener: (t: string, f: () => void) => listeners.set(t, f),
    removeEventListener: (t: string) => listeners.delete(t),
  });
  const frames: Array<() => void> = [];
  vi.stubGlobal("requestAnimationFrame", (f: () => void) => frames.push(f));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.splice(id - 1, 1));
  return { load: () => listeners.get("load")?.(), frame: () => frames.shift()?.(), listeners };
}

describe("after the page has loaded", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("waits for load while the page is still loading, then runs once", () => {
    const p = page("loading");
    const fn = vi.fn();
    afterLoad(fn);
    expect(fn).not.toHaveBeenCalled();
    p.load();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("runs on the next frame once the page has already loaded", () => {
    const p = page("complete");
    const fn = vi.fn();
    afterLoad(fn);
    expect(fn).not.toHaveBeenCalled();
    p.frame();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("never runs once cancelled", () => {
    const p = page("loading");
    const fn = vi.fn();
    afterLoad(fn)();
    p.load();
    expect(fn).not.toHaveBeenCalled();
    expect(p.listeners.size).toBe(0);
  });
});
