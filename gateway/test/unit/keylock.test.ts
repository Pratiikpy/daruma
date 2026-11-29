// The engine's key lock: one engine per key on a machine. Found 2026-11-29: a gateway stopped without a clean exit left
// its lock file, Windows gave its process id to `conhost.exe`, and every later gateway refused to start because "process
// 38972 already runs the engine for this key". The holder now renews the lock, and an unrenewed lock has no holder.
import { mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { KEY_LOCK_TTL_MS, renewKeyLock, takeKeyLock } from "../../src/service.js";

const AGENT = "0x00000000000000000000000000000000000000aa";
const lockIn = (dir: string) => join(dir, `daruma-engine-133-${AGENT}.lock`);

/** A real, live process that is not a gateway: what a recycled id points at. */
function stranger(): { pid: number; stop: () => void } {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  return { pid: child.pid ?? 0, stop: () => child.kill() };
}

describe("the engine's key lock", () => {
  it("is refused while a live holder keeps renewing it", () => {
    const dir = mkdtempSync(join(tmpdir(), "keylock-"));
    const other = stranger();
    try {
      writeFileSync(lockIn(dir), String(other.pid));
      expect(() => takeKeyLock(133, AGENT, { dir })).toThrow(`process ${other.pid} already runs the engine`);
    } finally {
      other.stop();
    }
  });

  it("is taken over when its id now belongs to another program that never renews it", () => {
    const dir = mkdtempSync(join(tmpdir(), "keylock-"));
    const recycled = stranger();
    try {
      writeFileSync(lockIn(dir), String(recycled.pid));
      const old = new Date(Date.now() - KEY_LOCK_TTL_MS - 1_000);
      utimesSync(lockIn(dir), old, old);
      expect(takeKeyLock(133, AGENT, { dir })).toBe(lockIn(dir));
      expect(readFileSync(lockIn(dir), "utf8")).toBe(String(process.pid));
    } finally {
      recycled.stop();
    }
  });

  it("is taken over at once when its process is gone", () => {
    const dir = mkdtempSync(join(tmpdir(), "keylock-"));
    writeFileSync(lockIn(dir), "999999");
    expect(takeKeyLock(133, AGENT, { dir })).toBe(lockIn(dir));
  });

  it("is renewed only by its holder", () => {
    const dir = mkdtempSync(join(tmpdir(), "keylock-"));
    const path = takeKeyLock(133, AGENT, { dir });
    const old = new Date(Date.now() - 60_000);
    utimesSync(path, old, old);
    expect(renewKeyLock(path)).toBe(true);
    // renewed: its time is now, so another process asking would find it fresh
    expect(Date.now() - statSync(path).mtimeMs).toBeLessThan(5_000);
    writeFileSync(path, "999999");
    expect(renewKeyLock(path)).toBe(false);
  });
});
