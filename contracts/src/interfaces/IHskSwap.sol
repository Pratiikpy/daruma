// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice The one SwapRouter02 call Daruma's vault makes (selector 0x04e45aaf), and the router's wiring reads.
interface ISwapRouter02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);

    function factory() external view returns (address);
}

/// @notice The HSKSwap V3 factory's pool lookup.
interface IV3Factory {
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address pool);
}

/// @notice The DecisionBook surface the vault uses.
interface IDecisionBookForVault {
    struct Note {
        address pool;
        bool above;
        int24 levelTick;
        uint16 probBps;
        uint32 horizon;
        bool trade;
    }

    /// @notice Whether a decision is revealed, its note, its commitment block and execution hash, and whether spent.
    function tradeView(uint256 id)
        external
        view
        returns (bool revealed, Note memory note, uint64 commitBlock, bytes32 executionHash, bool consumed);

    function consume(uint256 id, bytes32 executionHash) external;

    function sizeTierBps() external view returns (uint16);

    function MAX_COMMIT_AGE_BLOCKS() external view returns (uint64);
}

/// @notice The ReferenceFeed surface the vault uses.
interface IReferenceForVault {
    function read(address pool) external view returns (int24 tick, uint64 updatedAt, bool fresh);
}
