// At server start (Next.js `register`), before any visitor: start watching HSK Chain and begin the Limits screen's
// history scan, so the first page served does not wait for either.
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { live } = await import("./server/live");
  live();
}
