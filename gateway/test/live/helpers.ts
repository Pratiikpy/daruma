// An independent path to the chain for the live tests: plain JSON-RPC `eth_call` with viem's encoder and decoder only,
// no multicall, no client, no retry beyond a short wait on 429. The gateway's batched reads are checked against it.
import { decodeFunctionResult, encodeFunctionData, type Abi, type Address } from "viem";

export async function rawCall<const TAbi extends Abi>(
  rpcUrl: string,
  blockNumber: bigint,
  address: Address,
  abi: TAbi,
  functionName: string,
  args: readonly unknown[] = [],
): Promise<unknown> {
  const data = encodeFunctionData({ abi, functionName, args } as never);
  for (let attempt = 0; attempt < 8; attempt++) {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_call",
        params: [{ to: address, data }, `0x${blockNumber.toString(16)}`],
      }),
    });
    if (res.status === 429) {
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      continue;
    }
    const body = (await res.json()) as { result?: `0x${string}`; error?: { message: string } };
    if (body.error) throw new Error(body.error.message);
    return decodeFunctionResult({ abi, functionName, data: body.result } as never);
  }
  throw new Error("rate limited");
}
