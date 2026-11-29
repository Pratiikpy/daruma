// The event stream (BUILD-MAP "Event stream"): server-sent events with consecutive ids; a client that reconnects with
// Last-Event-ID (or ?after=) receives what it missed first. A comment line every 15 s keeps proxies from closing it.
import { frame, parseId } from "../../../server/bus";
import { live } from "../../../server/live";
import { labelled } from "../../../server/mode";

export const dynamic = "force-dynamic";

const HEARTBEAT_MS = 15_000;
const MAX_STREAMS = 64;
let open = 0;

function handleGET(req: Request): Response {
  if (open >= MAX_STREAMS) {
    return new Response(
      JSON.stringify({ error: { code: "RATE_LIMITED", message: `at most ${MAX_STREAMS} streams` } }),
      {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "5" },
      },
    );
  }
  const url = new URL(req.url);
  const { epoch, seq: after } = parseId(req.headers.get("last-event-id") ?? url.searchParams.get("after"));
  const l = live();
  const encoder = new TextEncoder();
  let stop: (() => void) | undefined;
  let beat: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    stop?.();
    if (beat) clearInterval(beat);
    open--;
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      open++;
      const send = (text: string): void => controller.enqueue(encoder.encode(text));
      send("retry: 2000\n\n");
      stop = l.bus.subscribe((e) => send(frame(e, l.bus.epoch)), after, epoch);
      beat = setInterval(() => send(": alive\n\n"), HEARTBEAT_MS);
      req.signal.addEventListener("abort", () => {
        close();
        try {
          controller.close();
        } catch {
          // already closed
        }
      });
    },
    cancel() {
      close();
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}

export async function GET(...args: Parameters<typeof handleGET>): Promise<Response> {
  return labelled(await handleGET(...args));
}
