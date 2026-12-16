# Security review: TokenStreams (lazy-ants/token-streams)

Reviewer: Ahmed Ayman
Date: 16 December 2026
Commit reviewed: `0f9c85ac33fd9abf2fec737e750089bab62df1b6` (16 Dec 2026)
Scope: `src/TokenStreams.sol` (155 lines), `src/libraries/SafeTransferLib.sol` (24 lines)
Out of scope: tests, deployment scripts, the front end, anything outside this repository.
Type: independent manual review. Not a formal audit, no warranty, no on-chain exploit attempted.

## Summary

| Severity | Count |
|---|---|
| Critical | 0 |
| High | 0 |
| Medium | 0 |
| Low | 1 |
| Informational | 4 |

The contract is small, readable, and the core accounting is correct. Linear unlock, the
`deposit = withdrawn + remaining` relation, and the cancel split all hold under the checks I ran
(details in "What I verified"). I found no way to pay a recipient more than `deposit`, no way to
withdraw another stream's funds, and no reentrancy path to double-spend. The one real defect is a
missing recipient check that lets a deposit be stranded permanently.

## L-01: A stream whose recipient is the contract itself locks the deposit forever

**Severity:** Low (impact: permanent loss of the deposit; likelihood: low, needs the sender to pass
the contract's own address)
**Location:** `TokenStreams.sol:83-111` (`create`), interacting with `withdraw` (`:113`) and
`cancel` (`:132`)

`create` validates that `recipient != address(0)` but accepts `recipient == address(this)`.

Two consequences follow:

1. `withdraw` requires `msg.sender == s.recipient`. When the recipient is the contract, no external
   account can ever satisfy that, and the contract has no self-call path. The unlocked balance is
   unreachable.
2. The sender can call `cancel`, but `cancel` pays the recipient's share to `address(this)`: a
   transfer from the contract to itself, which succeeds and changes no balance. The stream is then
   deleted, so the tokens sit in the contract with **no stream owing them**. That breaks the
   project's own stated invariant ("the contract always holds exactly what live streams still
   owe"), and nothing in the contract can move them afterwards. Every other stream of that token
   stays fully backed, so this is stranded value rather than a theft primitive.

**Reproduction sketch (Foundry):**

```solidity
function test_recipientIsSelfStrandsDeposit() public {
    uint40 start = uint40(block.timestamp);
    uint256 id = streams.create(address(streams), IERC20(address(token)), 100e18, start, start + 1 days);
    vm.warp(start + 2 days);

    // Only the contract itself could withdraw, and it cannot call itself.
    assertEq(streams.withdrawable(id), 100e18);
    vm.expectRevert(TokenStreams.NotRecipient.selector);
    streams.withdraw(id, 100e18);

    // The sender cancels: the recipient share is a self-transfer, the stream is deleted,
    // and the tokens stay in the contract with no obligation attached.
    vm.prank(sender);
    streams.cancel(id);
    assertEq(token.balanceOf(address(streams)), 100e18);
    assertEq(streams.liveObligations(), 0); // invariant broken
}
```

**Recommendation:** reject it in `create`, next to the existing zero-address check:

```solidity
if (recipient == address(this)) revert InvalidRecipient();
```

Add a handler call to the invariant suite that creates a stream with `recipient = address(this)` so
the property is covered by the fuzzer, not only by a unit test.

## I-01: No recovery path if the token blocks a participant

`withdraw` and `cancel` both push tokens to fixed addresses. If the token can block transfers to
the recipient (a blacklist, a pause, a frozen account), `withdraw` reverts for the recipient and
`cancel` reverts for **both** parties, because the recipient transfer happens before the sender
refund. The sender cannot recover the unvested part either. This is inherent to push payments with
an external token, but it is worth stating in the docs, and worth considering a
`cancelTo(address)` that lets the sender redirect only their own refund.

## I-02: The fee-on-transfer guard trusts `balanceOf`

`create` measures `balanceOf(address(this))` before and after `transferFrom`. That is best-effort:
a token whose `balanceOf` is manipulable, or one that credits the contract from a third party in the
same transaction, can make the check pass without the contract receiving `deposit`. The contract
already documents that fee-on-transfer and rebasing tokens are unsupported, so this is a note about
how strong the guard is, not a break of the stated design.

## I-03: One global reentrancy lock blocks batching

`nonReentrant` uses a single `_locked` flag for every entry point and every stream. A recipient
cannot withdraw from two streams in one transaction (through a multicall or a router), and a token
with a transfer hook cannot call back into `create`. That is a deliberate safety trade-off, but it
should be documented as a limitation, since integrators will hit it.

## I-04: Views revert for finished streams instead of returning zero

`withdrawable`, `streamedAmount` and `remainingBalance` all call `_existing`, which reverts with
`StreamNotFound` once a stream is deleted. A dashboard or a payout bot that loops over ids must
`try/catch` every call. Returning zero for a deleted id, or exposing `exists(id)`, would be kinder
to integrators.

## What I verified and found sound

- **Conservation:** `withdraw` credits at most `_streamed(s) - s.withdrawn`, and `cancel` splits
  `deposit - withdrawn` into exactly two parts, so `paid + refunded <= deposit` always.
- **Bounds:** `deposit` is capped at `type(uint128).max`, `withdrawn` is only ever increased by a
  value bounded by `deposit`, and `uint128(amount)` therefore cannot truncate.
- **Overflow:** `uint256(s.deposit) * (block.timestamp - s.start)` cannot overflow: the deposit is
  at most 2^128 and the time delta at most 2^40.
- **Checks-effects-interactions:** `withdraw` writes `withdrawn` and deletes the stream before
  transferring; `cancel` deletes before both transfers. The global lock covers the rest.
- **Access control:** only the recipient can withdraw; only a participant can cancel; only the
  sender's own tokens are pulled, through `transferFrom`.
- **Rounding:** integer division in `_streamed` can only under-pay the recipient at any instant,
  never over-pay, and the final state at `end` is exact.
- **Deletion:** a stream is deleted only when `withdrawn == deposit` or on cancel, so no stream can
  be paid twice.

## Notes for the maintainers

The repository is in good shape: the code is short, the errors are typed, the invariant suite exists,
and the README's safety claims match the code apart from L-01. I would fix L-01, add the
corresponding handler call, and add one line to the README's "Safety properties" about the token
behaviour the contract does and does not defend against.
