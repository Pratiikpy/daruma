// The live card now, as JSON, with the block it was read at (PRD C1). The same card the event stream carries.
import { live } from "../../../server/live";

export const dynamic = "force-dynamic";

const json = (v: unknown, status = 200): Response =>
  new Response(
    JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x)),
    {
      status,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    },
  );

export async function GET(): Promise<Response> {
  const l = live();
  const card = l.card ?? (await l.tick().catch(() => undefined));
  if (!card)
    return json({ error: { code: "NOT_READY", message: l.error ?? "the first block has not been read yet" } }, 503);
  return json({ card, seq: l.bus.head(), error: l.error ?? null });
}
