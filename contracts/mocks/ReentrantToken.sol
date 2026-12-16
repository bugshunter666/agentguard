// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {MockERC20} from "./MockERC20.sol";

interface IHook {
    function onTransfer(address token, address to, uint256 amount) external;
}

/// @notice A token that calls a hook on every transfer, so a test can try to re-enter the guard
/// in the middle of a spend.
contract ReentrantToken is MockERC20 {
    address public callback;
    bool private _inHook;

    function setCallback(address callback_) external {
        callback = callback_;
    }

    function transfer(address to, uint256 amount) public override returns (bool) {
        if (callback != address(0) && !_inHook) {
            _inHook = true;
            IHook(callback).onTransfer(address(this), to, amount);
            _inHook = false;
        }
        return super.transfer(to, amount);
    }
}
