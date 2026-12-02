// One slice of the Korean faces (server/koFaces.ts). Only the files the face stylesheets name are served; a slice never
// changes for a given name, so it is cached for good.
import { readFile } from "node:fs/promises";
import { koFaces } from "../../../../server/koFaces";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, ctx: { params: Promise<{ file: string }> }): Promise<Response> {
  const { file } = await ctx.params;
  const path = koFaces().files.get(file);
  if (path === undefined) return new Response("no such font file", { status: 404 });
  return new Response(new Uint8Array(await readFile(/* turbopackIgnore: true */ path)), {
    headers: { "content-type": "font/woff2", "cache-control": "public, max-age=31536000, immutable" },
  });
}
