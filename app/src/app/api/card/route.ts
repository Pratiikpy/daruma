// The live card now, as JSON, with the block it was read at (PRD C1). The same card the event stream carries.
import { live } from "../../../server/live";
import { labelled } from "../../../server/mode";

export const dynamic = "force-dynamic";

const json = (v: unknown, status = 200): Response =>
  new Response(
    JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x)),
    {
      status,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    },
  );

async function handleGET(): Promise<Response> {
  const l = live();
  const card = l.card ?? (await l.tick().catch(() => undefined));
  if (!card)
    return json({ error: { code: "NOT_READY", message: l.error ?? "the first block has not been read yet" } }, 503);
  return json({ card, seq: l.bus.head(), error: l.error ?? null });
}

export async function GET(...args: Parameters<typeof handleGET>): Promise<Response> {
  return labelled(await handleGET(...args));
}
