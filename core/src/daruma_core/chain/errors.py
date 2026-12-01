"""The contracts' custom errors by selector, so a refusal reads as the vault's own word (``SpotOffTwap(-312)``), not
as hex. Written from the compiled ABIs of MandateVault, ArbExecutor, DecisionBook and ReferenceFeed (including the
libraries' errors they declare); ``tests/test_chain_errors.py`` fails if a contract's errors change and this does not.
"""

from __future__ import annotations

from eth_abi.abi import decode
from eth_abi.exceptions import DecodingError
from eth_hash.auto import keccak

SIGNATURES = (
    "AgentBudget(uint256,uint256)",
    "AgentExpired()",
    "AlreadyConsumed(uint256)",
    "AnchorEmpty()",
    "AnchorNotContiguous(uint64)",
    "AssetCap(uint256,uint16)",
    "AssetNotListed(address)",
    "BadLeg()",
    "BadSignature()",
    "BelowMinimum(uint256,uint256)",
    "BoundsInvalid()",
    "BudgetExceeded(uint256,uint24)",
    "CannotRepay(uint256,uint256)",
    "CashFloor(uint256,uint16)",
    "ChangeExpired(uint64)",
    "CommitSameBlock(uint256)",
    "CommitTooOld(uint256)",
    "Cooldown(uint64)",
    "DailyCost(uint256,uint256)",
    "DailyNotional(uint256,uint256)",
    "DeadlineInvalid()",
    "DecisionMismatch(uint256)",
    "DecisionNotRevealed(uint256)",
    "DecisionSpent(uint256)",
    "DelayTooShort(uint32)",
    "EntriesArePaused(bytes32)",
    "EntriesPaused()",
    "ExactAmountNotReceived(uint256,uint256)",
    "ExceedsPosition(uint256,uint256)",
    "ExecutionHashMismatch(uint256)",
    "Expired()",
    "HorizonNotReached(uint256,uint64)",
    "InvalidMandate(bytes32)",
    "InvalidNote()",
    "InvalidShortString()",
    "InvalidTiers()",
    "Leftover(address,uint256)",
    "LengthMismatch()",
    "LevelOutOfBand(int24,int24)",
    "LiquidityTooLow(uint128)",
    "LooseningPending()",
    "MandateExpired()",
    "NoTradeCommitted(uint256)",
    "NotAVenue(address)",
    "NotAgent()",
    "NotGuardian()",
    "NotKeeper()",
    "NotOwner()",
    "NotProfitable(uint256,uint256)",
    "NotTighter(uint8)",
    "NotVault()",
    "NothingQueued()",
    "NothingToSell()",
    "OwnableInvalidOwner(address)",
    "OwnableUnauthorizedAccount(address)",
    "PartialFill(uint256,uint256)",
    "PoolInvalid(bytes32)",
    "PoolLocked()",
    "PoolNotAllowed(address)",
    "PoolNotConfigured(address)",
    "PoolOffReference(int256)",
    "ProbabilityTooLow(uint16,uint16)",
    "ReceivedMismatch(uint256,uint256)",
    "ReentrancyGuardReentrantCall()",
    "ReentryBlocked(uint64)",
    "ReferenceStale(address)",
    "RenounceDisabled()",
    "RevealMismatch(uint256)",
    "RevealWindowOpen(uint256,uint64)",
    "RolesNotDistinct()",
    "RouterChanged()",
    "RuleExhausted(bytes32,uint256,uint256)",
    "RuleExpired(bytes32)",
    "RuleFillTooLarge(uint256,uint256)",
    "RuleInvalid()",
    "RuleRevoked(bytes32)",
    "RuleTooSoon(uint64)",
    "SafeCastOverflowedUintToInt(uint256)",
    "SafeERC20FailedOperation(address)",
    "SellOnly(address)",
    "SignatureExpired(uint256)",
    "SpotOffAnchor(int256)",
    "SpotOffReference(int256)",
    "SpotOffTwap(int256)",
    "Stale(address,uint64)",
    "StepTooLarge(uint256,uint24)",
    "StopNotTriggered()",
    "StringTooLong(string)",
    "TokenChanged(address)",
    "TooEarly(uint64)",
    "TooManyPools()",
    "TooManyTrades()",
    "TooSoon(uint64)",
    "TradeFlagMismatch(uint256)",
    "TradeTooLarge(uint256,uint256)",
    "TwapUnavailable(address)",
    "UnexpectedCaller(address)",
    "UnknownDecision(uint256)",
    "UnknownFactory(address)",
    "UnsupportedToken(address)",
    "VaultAlreadyBound()",
    "VaultHalted()",
    "VaultNotBound()",
    "VaultPaused()",
    "WrongStatus(uint256,uint8)",
    "ZeroAddress()",
    "ZeroAmount()",
)

_BY_SELECTOR = {keccak(s.encode())[:4].hex(): s for s in SIGNATURES}


def _types(sig: str) -> list[str]:
    inner = sig[sig.index("(") + 1 : -1]
    out: list[str] = []
    depth, cur = 0, ""
    for ch in inner:
        if ch == "," and depth == 0:
            out.append(cur)
            cur = ""
            continue
        depth += ch == "("
        depth -= ch == ")"
        cur += ch
    return [*out, cur] if cur else out


def describe(data: str) -> str:
    """Revert data as ``Name(arg, ...)`` when it is one of the contracts' errors, ``Error("…")`` for a string revert,
    and the hex otherwise."""
    hexdata = data[2:] if data.startswith("0x") else data
    sel, rest = hexdata[:8].lower(), bytes.fromhex(hexdata[8:]) if len(hexdata) > 8 else b""
    if sel == "08c379a0":
        try:
            return f'Error("{decode(["string"], rest)[0]}")'
        except DecodingError:
            return "0x" + hexdata
    sig = _BY_SELECTOR.get(sel)
    if sig is None:
        return "0x" + hexdata
    try:
        args = decode(_types(sig), rest)
    except DecodingError:
        return sig
    shown = ", ".join("0x" + a.hex() if isinstance(a, bytes) else str(a) for a in args)
    return f"{sig[: sig.index('(')]}({shown})"
