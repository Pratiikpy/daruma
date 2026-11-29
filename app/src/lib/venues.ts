/**
 * The venues an arbitrage can touch, by pool address, so the proof names them instead of showing bare addresses.
 * Verified on HSK Chain mainnet (research/hsk/HSK_FACTS.md): HSKSwap's WHSK/USDT pool and the two V2 pairs for it.
 */
const VENUES: Readonly<Record<number, Readonly<Record<string, string>>>> = {
  177: {
    "0x4ff515761864e7838b0adb8b5b2b8b7a068905dc": "HSKSwap",
    "0xf8365695ccc4fca53241d7d42bbdc3b2e7d43ae4": "HyperIndex",
    "0x340bdfc78724b3c4e28385462d9a36d469ad047b": "WoofSwap",
  },
};

/** The venue's name, or null when the pool is not one Daruma knows. */
export function venueOf(chainId: number, pool: string): string | null {
  return VENUES[chainId]?.[pool.toLowerCase()] ?? null;
}
