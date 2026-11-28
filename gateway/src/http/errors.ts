// One error envelope and one code set for every route (research/harvest/CHAIN_LAYER_SPEC.md 4.3). Errors raised
// inside the gateway carry their code as the message prefix ("NO_ROUTE_FOUND: ..."); anything without a known code is
// an internal error and says so, without the stack.

export const ERROR_CODES = {
  INVALID_PARAMS: { status: 400, retryable: false },
  UNAUTHORIZED: { status: 401, retryable: false },
  FORBIDDEN: { status: 403, retryable: false },
  UNKNOWN_TOKEN: { status: 404, retryable: false },
  POOL_NOT_VERIFIED: { status: 400, retryable: false },
  NO_ROUTE_FOUND: { status: 404, retryable: false },
  QUOTE_DISAGREEMENT: { status: 409, retryable: false },
  TWAP_UNAVAILABLE: { status: 409, retryable: false },
  REORGED: { status: 409, retryable: true },
  RATE_LIMITED: { status: 429, retryable: true },
  RPC_UNAVAILABLE: { status: 503, retryable: true },
  NOT_READY: { status: 503, retryable: true },
  UNKNOWN_INTENT: { status: 404, retryable: false },
  ALREADY_SETTLED: { status: 409, retryable: false },
  IDEMPOTENCY_CONFLICT: { status: 409, retryable: false },
  TERMS_MISMATCH: { status: 400, retryable: false },
  LEASE_NOT_HELD: { status: 503, retryable: true },
  HALTED: { status: 423, retryable: false },
  INTERNAL: { status: 500, retryable: false },
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

export interface ErrorEnvelope {
  readonly error: {
    readonly code: ErrorCode;
    readonly message: string;
    readonly retryable: boolean;
    readonly details: Record<string, unknown>;
  };
  readonly requestId: string;
  readonly chainId: number;
}

/** The code a message starts with, or null. */
export function codeOf(message: string): ErrorCode | null {
  const m = /^([A-Z_]+):/.exec(message);
  const code = m?.[1];
  return code !== undefined && code in ERROR_CODES ? (code as ErrorCode) : null;
}

export function statusOf(code: ErrorCode): number {
  return ERROR_CODES[code].status;
}

/** Build the envelope. Without a code, the message is read for one; with none, it is an internal error. */
export function errorEnvelope(
  code: ErrorCode | null,
  message: string,
  chainId: number,
  requestId: string,
  details: Record<string, unknown> = {},
): ErrorEnvelope {
  const found = code ?? codeOf(message) ?? "INTERNAL";
  const text = found === "INTERNAL" ? "internal error" : message.replace(/^[A-Z_]+:\s*/, "");
  return {
    error: {
      code: found,
      message: text,
      retryable: ERROR_CODES[found].retryable,
      details: toJson(details) as Record<string, unknown>,
    },
    requestId,
    chainId,
  };
}

/** Every bigint as a decimal string, everything else unchanged: amounts never travel as JSON numbers. */
export function toJson(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(toJson);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = toJson(v);
    return out;
  }
  return value;
}
