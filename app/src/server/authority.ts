/**
 * Every route in the app that can change anything, and what authorises it (PRD C11). A route that changes something is
 * one that answers a method other than GET; reads are GETs, with the one exception declared in `READ_ONLY_POSTS` (a
 * read too long for a URL), whose refusal of every write the test proves. The authority is always the owner's wallet:
 * the app holds no key and has no account of its own, so a request without the owner's signature can change nothing.
 *
 * `test/unit/authority.test.ts` reads every route file, fails if one answers a changing method without an entry here,
 * and sends each listed route the requests an attacker would: nothing, junk, the right shape with no signature, and a
 * stranger's signature. Each is refused, and nothing reaches the gateway.
 */
export interface Authority {
  /** The method the route answers. */
  readonly method: "POST" | "PUT" | "PATCH" | "DELETE";
  /** What it changes. */
  readonly changes: string;
  /** What must be presented, and who checks it. */
  readonly requires: string;
}

export const MUTATING_ROUTES: Readonly<Record<string, Authority>> = {
  "/api/controls/relay": {
    method: "POST",
    changes: "the vault's mandate, through the gateway's keeper, which carries the owner's signature on chain",
    requires:
      "the owner's EIP-712 signature over exactly the new mandate at the vault's current nonce, valid for at most 30 " +
      "minutes: checked here against the vault's owner (ERC-1271 too), by the gateway's preflight, and by the vault",
  },
};

/**
 * Routes that answer POST only because their read is too long for a URL, and change nothing. Each relays reading
 * methods alone; `test/unit/authority.test.ts` sends each a write and requires a 403 with nothing sent.
 */
export const READ_ONLY_POSTS: Readonly<Record<string, string>> = {
  "/api/rpc":
    "a JSON-RPC batch of reading methods only (eth_chainId, eth_blockNumber, eth_getBlockByNumber, eth_call, " +
    "eth_getLogs), relayed to HSK Chain: the attack panel's batch carries code overrides too long for a query string",
};
