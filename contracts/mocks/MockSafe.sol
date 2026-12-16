// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @notice Minimal stand-in for a Safe with this module enabled. `callModule` is what the Safe's
/// owner executes (a Safe transaction that calls the module); `execTransactionFromModule` is the
/// hook the module uses to move funds out of the Safe.
contract MockSafe {
    address public module;

    function enableModule(address module_) external {
        module = module_;
    }

    /// @dev Calls `target` with msg.sender == this contract, bubbling up any revert data.
    function callModule(address target, bytes memory data) external {
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 0x20), mload(ret))
            }
        }
    }

    function execTransactionFromModule(address to, uint256 value, bytes calldata data, uint8 operation)
        external
        returns (bool success)
    {
        require(msg.sender == module, "only module");
        require(operation == 0, "call only");
        (success,) = to.call{value: value}(data);
    }
}
