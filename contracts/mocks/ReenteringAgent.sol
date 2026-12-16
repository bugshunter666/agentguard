// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

interface IGuard {
    function spend(address token, address to, uint256 amount) external;
}

/// @notice Stands in for an agent contract that reacts to token transfers. It gives a token the
/// chance to make the agent spend twice inside one transaction.
contract ReenteringAgent {
    IGuard public immutable guard;

    constructor(IGuard guard_) {
        guard = guard_;
    }

    function spend(address token, address to, uint256 amount) external {
        guard.spend(token, to, amount);
    }

    function onTransfer(address token, address to, uint256 amount) external {
        try guard.spend(token, to, amount) {} catch {}
    }
}
