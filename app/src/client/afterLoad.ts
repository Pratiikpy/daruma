/**
 * Run `fn` once the page has loaded, never before its first paint: the live stream and the panels' first fetches wait
 * for it. The server has already rendered every figure at the latest block, so the wait is not seen, and a connection
 * that never closes (the event stream) is no longer counted against the first paint (F4: on a simulated mid-range
 * phone it held the chat, desk and limits pages' first paint to 2.6 s). Returns the cancel.
 */
export function afterLoad(fn: () => void): () => void {
  if (document.readyState === "complete") {
    // already loaded: the next frame, so the page this effect belongs to has painted
    const id = requestAnimationFrame(() => fn());
    return () => cancelAnimationFrame(id);
  }
  const onLoad = (): void => fn();
  window.addEventListener("load", onLoad, { once: true });
  return () => window.removeEventListener("load", onLoad);
}
