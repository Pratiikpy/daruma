// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Test tokens the token safety check must refuse (PRD P11), deployed only on local forks by the gateway's
///         tests. The deployer is exempt from every rule, so it can seed a pool; every other holder is not.

/// @notice Keeps 5% of every transfer that does not involve the deployer, as a fee-on-transfer token does.
contract TaxToken is ERC20 {
    address public immutable exempt;
    uint256 public constant TAX_BPS = 500;

    constructor() ERC20("Taxed", "TAX") {
        exempt = msg.sender;
        _mint(msg.sender, 1_000_000 ether);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from == address(0) || from == exempt || to == exempt) {
            super._update(from, to, value);
            return;
        }
        uint256 fee = value * TAX_BPS / 10_000;
        super._update(from, exempt, fee);
        super._update(from, to, value - fee);
    }
}

/// @notice Lets anyone buy, but refuses any transfer into `pool` from a holder other than the deployer: a sell block.
contract SellBlockToken is ERC20 {
    address public immutable exempt;
    address public pool;

    constructor() ERC20("Blocked", "BLOCK") {
        exempt = msg.sender;
        _mint(msg.sender, 1_000_000 ether);
    }

    function setPool(address pool_) external {
        require(msg.sender == exempt, "only the deployer");
        pool = pool_;
    }

    function _update(address from, address to, uint256 value) internal override {
        require(to != pool || from == exempt || from == address(0), "sells are blocked");
        super._update(from, to, value);
    }
}

/// @notice Refuses to deliver to any contract but its pool: a holder like the vault can never receive or sell it.
contract ContractBlockToken is ERC20 {
    address public immutable exempt;
    address public pool;

    constructor() ERC20("NoContracts", "NOC") {
        exempt = msg.sender;
        _mint(msg.sender, 1_000_000 ether);
    }

    function setPool(address pool_) external {
        require(msg.sender == exempt, "only the deployer");
        pool = pool_;
    }

    function _update(address from, address to, uint256 value) internal override {
        require(to == pool || to.code.length == 0 || from == exempt || from == address(0), "contracts may not hold it");
        super._update(from, to, value);
    }
}

/// @notice A clean token for its first half hour, then keeps 5% of every transfer not involving the deployer.
contract DelayedTaxToken is ERC20 {
    address public immutable exempt;
    uint256 public immutable taxFrom;

    constructor() ERC20("Later", "LATE") {
        exempt = msg.sender;
        taxFrom = block.timestamp + 30 minutes;
        _mint(msg.sender, 1_000_000 ether);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (block.timestamp < taxFrom || from == address(0) || from == exempt || to == exempt) {
            super._update(from, to, value);
            return;
        }
        uint256 fee = value * 500 / 10_000;
        super._update(from, exempt, fee);
        super._update(from, to, value - fee);
    }
}

/// @notice Behaves as a plain token today, but its owner may set a tax at any time: a control the check must name.
contract OwnedTaxToken is ERC20 {
    address public owner;
    uint256 public taxBps;

    constructor() ERC20("Owned", "OWN") {
        owner = msg.sender;
        _mint(msg.sender, 1_000_000 ether);
    }

    function setTax(uint256 bps) external {
        require(msg.sender == owner, "only the owner");
        taxBps = bps;
    }

    function _update(address from, address to, uint256 value) internal override {
        uint256 fee = from == address(0) || from == owner || to == owner ? 0 : value * taxBps / 10_000;
        if (fee > 0) super._update(from, owner, fee);
        super._update(from, to, value - fee);
    }
}
