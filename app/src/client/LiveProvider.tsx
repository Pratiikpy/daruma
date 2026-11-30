"use client";
/**
 * One connection to the event stream for the whole page: the strip, the live card and anything else that shows the
 * vault read it from here, so a page holds one stream however many places show the chain.
 */
import { createContext, useContext, type ReactNode } from "react";
import type { LiveCard } from "../lib/card";
import { useLiveCard, type LiveState, type Wire } from "./useLiveCard";

const Live = createContext<LiveState | null>(null);

export function LiveProvider({
  initial,
  initialError = null,
  seq,
  epoch,
  children,
}: {
  initial: Wire<LiveCard> | null;
  /** The server's own last read failed: the page starts knowing it, not at the stream's next event. */
  initialError?: string | null;
  seq: number;
  epoch: string;
  children: ReactNode;
}) {
  const state = useLiveCard(initial, seq, epoch, initialError);
  return <Live.Provider value={state}>{children}</Live.Provider>;
}

export function useLive(): LiveState {
  const v = useContext(Live);
  if (v === null) throw new Error("useLive outside LiveProvider");
  return v;
}
