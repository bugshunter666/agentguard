// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

interface ISafe {
    function execTransactionFromModule(address to, uint256 value, bytes calldata data, uint8 operation)
        external
        returns (bool success);
}

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
}

/// @title AgentGuard
/// @notice A Safe module that gives an autonomous agent a bounded spending mandate.
/// @dev The Safe enables this module once. From then on the Safe can issue, tighten and revoke
/// mandates per (agent, token). The agent can move the Safe's tokens only through `spend`, and only
/// inside the mandate: per-transaction cap, per-period cap, expiry, and an optional recipient
/// allowlist. The module never holds funds and cannot move anything the mandate does not allow.
contract AgentGuard {
    uint8 private constant CALL = 0;

    struct Mandate {
        uint128 perTxCap;
        uint128 periodCap;
        uint128 spentInPeriod;
        uint64 periodLength;
        uint64 periodStart;
        uint64 expiry;
        bool allowlistOnly;
        bool active;
    }

    ISafe public immutable safe;

    /// @notice agent => token => mandate
    mapping(address => mapping(address => Mandate)) public mandates;
    /// @notice agent => token => recipient => allowed
    mapping(address => mapping(address => mapping(address => bool))) public allowedRecipient;

    error NotSafe();
    error NotAgent();
    error NoMandate();
    error MandateExpired();
    error ZeroAmount();
    error BadRecipient();
    error PerTxCapExceeded();
    error PeriodCapExceeded();
    error RecipientNotAllowed();
    error ExecutionFailed();

    event MandateSet(
        address indexed agent,
        address indexed token,
        uint128 perTxCap,
        uint128 periodCap,
        uint64 periodLength,
        uint64 expiry
    );
    event MandateRevoked(address indexed agent, address indexed token);
    event RecipientSet(address indexed agent, address indexed token, address indexed recipient, bool allowed);
    event Spent(address indexed agent, address indexed token, address indexed to, uint256 amount, uint256 spentInPeriod);

    modifier onlySafe() {
        if (msg.sender != address(safe)) revert NotSafe();
        _;
    }

    constructor(ISafe safe_) {
        if (address(safe_) == address(0)) revert BadRecipient();
        safe = safe_;
    }

    // ---------------------------------------------------------------------
    // Safe-only configuration
    // ---------------------------------------------------------------------

    /// @notice Issue or tighten a mandate. Always resets the current period.
    function setMandate(
        address agent,
        address token,
        uint128 perTxCap,
        uint128 periodCap,
        uint64 periodLength,
        uint64 expiry
    ) external onlySafe {
        if (agent == address(0) || token == address(0)) revert BadRecipient();
        if (perTxCap == 0 || periodCap == 0 || periodLength == 0) revert ZeroAmount();
        if (perTxCap > periodCap) revert PerTxCapExceeded();
        if (expiry <= block.timestamp) revert MandateExpired();

        mandates[agent][token] = Mandate({
            perTxCap: perTxCap,
            periodCap: periodCap,
            spentInPeriod: 0,
            periodLength: periodLength,
            periodStart: uint64(block.timestamp),
            expiry: expiry,
            allowlistOnly: mandates[agent][token].allowlistOnly,
            active: true
        });

        emit MandateSet(agent, token, perTxCap, periodCap, periodLength, expiry);
    }

    /// @notice Turn the recipient allowlist on or off for a mandate. On means only listed addresses.
    function setAllowlistOnly(address agent, address token, bool only) external onlySafe {
        Mandate storage m = mandates[agent][token];
        if (!m.active) revert NoMandate();
        m.allowlistOnly = only;
    }

    /// @notice Allow or block one recipient for one agent and token.
    function setRecipient(address agent, address token, address recipient, bool allowed) external onlySafe {
        if (recipient == address(0)) revert BadRecipient();
        allowedRecipient[agent][token][recipient] = allowed;
        emit RecipientSet(agent, token, recipient, allowed);
    }

    /// @notice Kill a mandate immediately. The agent can spend nothing afterwards.
    function revoke(address agent, address token) external onlySafe {
        delete mandates[agent][token];
        emit MandateRevoked(agent, token);
    }

    // ---------------------------------------------------------------------
    // Agent path
    // ---------------------------------------------------------------------

    /// @notice Spend from the Safe under the caller's mandate.
    function spend(address token, address to, uint256 amount) external {
        address agent = msg.sender;
        if (amount == 0) revert ZeroAmount();
        if (to == address(0) || to == address(this) || to == address(safe)) revert BadRecipient();

        Mandate storage m = mandates[agent][token];
        if (!m.active) revert NoMandate();
        if (block.timestamp > m.expiry) revert MandateExpired();
        if (m.allowlistOnly && !allowedRecipient[agent][token][to]) revert RecipientNotAllowed();
        if (amount > m.perTxCap) revert PerTxCapExceeded();

        // Roll the window forward if it elapsed. The new window starts now, so a caller cannot
        // bank unused allowance from previous periods.
        if (block.timestamp >= uint256(m.periodStart) + m.periodLength) {
            m.periodStart = uint64(block.timestamp);
            m.spentInPeriod = 0;
        }

        uint256 spent = uint256(m.spentInPeriod) + amount;
        if (spent > m.periodCap) revert PeriodCapExceeded();

        // Effects before interaction: a token that calls back into `spend` sees the updated total.
        m.spentInPeriod = uint128(spent);

        bool ok = safe.execTransactionFromModule(token, 0, abi.encodeCall(IERC20.transfer, (to, amount)), CALL);
        if (!ok) revert ExecutionFailed();

        emit Spent(agent, token, to, amount, spent);
    }

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

    /// @notice How much the agent can move right now in one transaction.
    function remaining(address agent, address token) external view returns (uint256) {
        Mandate storage m = mandates[agent][token];
        if (!m.active || block.timestamp > m.expiry) return 0;

        uint256 spent = m.spentInPeriod;
        if (block.timestamp >= uint256(m.periodStart) + m.periodLength) spent = 0;

        uint256 left = uint256(m.periodCap) - spent;
        return left < m.perTxCap ? left : m.perTxCap;
    }

    /// @notice Seconds until the current period rolls over (0 if the mandate is dead).
    function periodEndsIn(address agent, address token) external view returns (uint256) {
        Mandate storage m = mandates[agent][token];
        if (!m.active) return 0;
        uint256 end = uint256(m.periodStart) + m.periodLength;
        return end > block.timestamp ? end - block.timestamp : 0;
    }
}
