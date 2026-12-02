// At server start (Next.js `register`), before any visitor: start watching HSK Chain and begin the Limits screen's
// history scan, so the first page served does not wait for either.
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  // a host with no disk the agent writes to (Vercel) copies the agent's public files from the origin first, so the
  // readers find them where they look, and keeps them fresh while the instance lives
  const { refreshMirror, pointAtMirror } = await import("./server/mirror");
  if (pointAtMirror()) {
    await refreshMirror();
    setInterval(() => void refreshMirror(), 15_000).unref();
  }
  const { live } = await import("./server/live");
  live();
}
