"use client";
/**
 * The live card in the browser (PRD C1): the server's event stream, reconnecting with exponential backoff (1 s to
 * 30 s, doubling), resuming from the last sequence number it saw, and dropping anything at or below it.
 *
 * Adapted from Vibe-Trading's `frontend/src/hooks/useSSE.ts`: its backoff and generation guard are kept; its LRU set of
 * random ids becomes a single sequence number, since the app's ids are consecutive.
 */
import { useEffect, useRef, useState } from "react";
import type { LiveCard } from "../lib/card";
import { afterLoad } from "./afterLoad";

export type StreamStatus = "connecting" | "live" | "reconnecting";

export interface LiveState {
  readonly card: Wire<LiveCard> | null;
  readonly status: StreamStatus;
  readonly error: string | null;
  /** While HSK Chain's RPC has asked the server to wait: when its next read will be (ms). */
  readonly busyUntil?: number | null;
  readonly seq: number;
}

/** What JSON makes of a card: every bigint arrives as a decimal string. */
export type Wire<T> = T extends bigint
  ? string
  : T extends readonly (infer U)[]
    ? readonly Wire<U>[]
    : T extends object
      ? { readonly [K in keyof T]: Wire<T[K]> }
      : T;

const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;

export function useLiveCard(
  initial: Wire<LiveCard> | null,
  initialSeq = 0,
  initialEpoch = "",
  initialError: string | null = null,
): LiveState {
  const [state, setState] = useState<LiveState>({
    card: initial,
    status: "connecting",
    error: initialError,
    seq: initialSeq,
  });
  const seqRef = useRef(initialSeq);
  const epochRef = useRef(initialEpoch);

  useEffect(() => {
    let generation = 0;
    let source: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retry = FIRST_RETRY_MS;
    let closed = false;

    const connect = (): void => {
      const mine = ++generation;
      const after = epochRef.current ? `${epochRef.current}.${seqRef.current}` : String(seqRef.current);
      source = new EventSource(`/api/events?after=${encodeURIComponent(after)}`);
      const fresh = (e: MessageEvent): boolean => {
        if (mine !== generation) return false;
        const [epoch = "", raw = ""] = e.lastEventId.split(".");
        const seq = Number(raw);
        if (!Number.isFinite(seq)) return false;
        if (epoch !== epochRef.current) {
          // a restarted server numbers from 1 again: take its numbering from here
          epochRef.current = epoch;
          seqRef.current = seq;
          return true;
        }
        if (seq <= seqRef.current) return false; // a replay we already have
        seqRef.current = seq;
        return true;
      };
      source.onopen = () => {
        if (mine !== generation) return;
        retry = FIRST_RETRY_MS;
        setState((s) => ({ ...s, status: "live" }));
      };
      source.addEventListener("card", (e) => {
        if (!fresh(e as MessageEvent)) return;
        const card = JSON.parse((e as MessageEvent).data as string) as Wire<LiveCard>;
        setState({ card, status: "live", error: null, busyUntil: null, seq: seqRef.current });
      });
      source.addEventListener("card.error", (e) => {
        if (!fresh(e as MessageEvent)) return;
        const { message, busyUntil } = JSON.parse((e as MessageEvent).data as string) as {
          message: string;
          busyUntil?: number | null;
        };
        setState((s) => ({ ...s, error: message, busyUntil: busyUntil ?? null, seq: seqRef.current }));
      });
      source.addEventListener("reset", (e) => {
        // the server no longer holds what we missed, or it is another process: what follows is the whole state
        if (mine !== generation) return;
        const { epoch } = JSON.parse((e as MessageEvent).data as string) as { epoch?: string };
        if (epoch) epochRef.current = epoch;
        seqRef.current = 0;
      });
      source.onerror = () => {
        if (closed || mine !== generation) return;
        source?.close();
        setState((s) => ({ ...s, status: "reconnecting" }));
        timer = setTimeout(connect, retry);
        retry = Math.min(retry * 2, MAX_RETRY_MS);
      };
    };

    const cancelStart = afterLoad(connect);
    return () => {
      closed = true;
      generation++;
      cancelStart();
      source?.close();
      if (timer) clearTimeout(timer);
    };
  }, []);

  return state;
}
