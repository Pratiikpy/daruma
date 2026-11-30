// The demo's wallet (F6): a real HSK Chain testnet account behind an EIP-1193 provider injected into the page, so the
// app's own wallet code runs and every signature and transaction is real. The key stays in this process: the page
// only sends requests out and gets answers back. Copied from the browser tests' shared harness
// (`design/shots/harness.cjs`), which proved this path on testnet in Z7a.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const APP = join(import.meta.dirname, "..", "..", "app");
const viem = require(join(APP, "node_modules", "viem"));
const { privateKeyToAccount } = require(join(APP, "node_modules", "viem", "accounts"));

export const RPC = "https://testnet.hsk.xyz";
export const chain = viem.defineChain({
  id: 133,
  name: "HSK Chain testnet",
  nativeCurrency: { name: "HSK", symbol: "HSK", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});
export const pub = viem.createPublicClient({ chain, transport: viem.http(RPC) });

/** One `NAME=value` line from a key file outside the repository. */
export function secret(file, name) {
  const line = readFileSync(file, "utf8")
    .split(/\r?\n/)
    .find((l) => l.startsWith(`${name}=`));
  if (!line) throw new Error(`${name} is not in ${file}`);
  return line.slice(name.length + 1).trim();
}

export const account = (key) => privateKeyToAccount(key);

/**
 * Answers the EIP-1193 calls the app makes, with this account; every method called is logged. It signs typed data only
 * for `vault`'s own EIP-712 domain on testnet, and sends transactions only to `vault`: the page cannot get the owner's
 * key to sign or pay for anything else (F7 security review).
 */
export function walletFor(acct, log, vault) {
  const own = (address) => typeof address === "string" && address.toLowerCase() === vault.toLowerCase();
  const wallet = viem.createWalletClient({ account: acct, chain, transport: viem.http(RPC) });
  return async (method, paramsJson) => {
    const params = JSON.parse(paramsJson);
    log.push(method);
    switch (method) {
      case "eth_requestAccounts":
      case "eth_accounts":
        return JSON.stringify([acct.address]);
      case "eth_chainId":
        return JSON.stringify("0x85");
      case "wallet_switchEthereumChain":
        return JSON.stringify(null);
      case "eth_signTypedData_v4": {
        const t = JSON.parse(params[1]);
        if (!own(t.domain?.verifyingContract) || Number(t.domain?.chainId) !== 133)
          return JSON.stringify({
            __error: { code: 4001, message: "the demo wallet signs only for the testnet vault" },
          });
        const { EIP712Domain: _domain, ...types } = t.types;
        const fields = types[t.primaryType];
        const message = Object.fromEntries(
          Object.entries(t.message).map(([k, v]) => {
            const f = fields.find((x) => x.name === k);
            return [k, f && /^u?int/.test(f.type) ? BigInt(v) : v];
          }),
        );
        return JSON.stringify(
          await acct.signTypedData({ domain: t.domain, types, primaryType: t.primaryType, message }),
        );
      }
      case "eth_sendTransaction": {
        const tx = params[0];
        if (!own(tx.to))
          return JSON.stringify({
            __error: { code: 4001, message: "the demo wallet sends only to the testnet vault" },
          });
        const hash = await wallet.sendTransaction({
          to: tx.to,
          data: tx.data,
          value: tx.value ? BigInt(tx.value) : 0n,
        });
        return JSON.stringify(hash);
      }
      default: {
        const res = await fetch(RPC, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        const j = await res.json();
        if (j.error) return JSON.stringify({ __error: j.error });
        return JSON.stringify(j.result);
      }
    }
  };
}

/** The provider the page sees: every request goes out to `walletFor` above. */
export const PROVIDER = `
  window.ethereum = {
    isScripted: true,
    on() {}, removeListener() {},
    async request({ method, params }) {
      const out = JSON.parse(await window.__wallet(method, JSON.stringify(params ?? [])));
      if (out && out.__error) { const e = new Error(out.__error.message); e.code = out.__error.code; e.data = out.__error.data; throw e; }
      return out;
    },
  };`;
