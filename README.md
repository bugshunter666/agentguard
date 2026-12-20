# AgentGuard

[![ci](https://github.com/bugshunter666/agentguard/actions/workflows/ci.yml/badge.svg)](https://github.com/bugshunter666/agentguard/actions/workflows/ci.yml)

A Safe module that gives an autonomous agent a **bounded spending mandate** instead of a private key.

If you let an agent pay for things, the usual options are bad: hand it the Safe's key (total control),
or pre-fund a hot wallet (unbounded loss). AgentGuard keeps the money in the Safe and lets the agent
move it only inside limits the owner sets, can tighten, and can kill in one transaction.

```
Safe (holds the funds)
 └── enables AgentGuard (this module)
      ├── owner sets a mandate per (agent, token):
      │     per-transaction cap · per-period cap · period length · expiry · optional recipient allowlist
      └── agent calls spend(token, to, amount)
            → module checks the mandate
            → module asks the Safe to transfer
            → Safe pays the recipient directly (the module never holds funds)
```

## Why this and not a key

| Risk | With a raw key | With AgentGuard |
|---|---|---|
| Agent key leaks | everything is gone | loss capped at the remaining period allowance |
| Agent loops or misreads a price | drains the wallet in one tx | per-transaction and per-period caps stop it |
| Agent is tricked into paying an attacker | full balance sent | allowlist rejects unknown recipients |
| You want it to stop now | rotate the key, move the funds | one `revoke` transaction |
| Forgotten integration still running | unbounded | the mandate expires on its own |

## Layout

```
contracts/AgentGuard.sol          the module (Safe-only config, agent-only spend path)
contracts/mocks/                  MockSafe, MockERC20, ReentrantToken, ReenteringAgent (tests only)
scripts/compile.js                solc-js build → build/artifacts.json
scripts/deploy.js                 deploy to any EVM chain, prints the address
test/agentguard.test.js           11 tests, including a reentrancy attack
AUDIT-token-streams.md            a separate security review I wrote (sample of the review work)
```

## Quick start

```bash
npm install
npm run compile
npm test
```

Expected: `11 passing`.

## Deploy to Base Sepolia

The module is deployed once per Safe. Steps:

1. Get testnet ETH for the deployer address from a Base Sepolia faucet.
2. Deploy:

```bash
RPC_URL=https://sepolia.base.org \
PRIVATE_KEY=0x... \
SAFE_ADDRESS=0xYourSafe \
npm run deploy
```

3. From the Safe, call `enableModule(<AgentGuard address>)`.
4. From the Safe, call `setMandate(agent, token, perTxCap, periodCap, periodLength, expiry)`.

Expected address for the prepared deployer (funded but not yet deployed at the time of writing):
`0x568f5B01361144Eaf998136ca6967d16FE250E50`

The contract compiles with `evmVersion: shanghai`, so it runs on any current EVM chain, Base included.

## Security model

**What it enforces**

- Only the Safe can create, tighten, allowlist or revoke a mandate. The agent cannot widen its own limits.
- `spend` checks, in order: an active mandate, expiry, per-transaction cap, recipient allowlist, then the
  period cap. State is written **before** the external call, so a token that re-enters `spend` sees the
  updated total and cannot double-spend (there is a test for exactly this).
- Unused allowance does not roll over: a new period starts when the old one is first touched.
- The module holds no funds and has no withdraw function. Every payment leaves the Safe directly.

**What it does not do**

- It does not protect the Safe's owner key, or a Safe owner who signs a bad mandate.
- It does not understand token value: `perTxCap` is denominated in the token, so set it per token.
- It does not stop a malicious token contract, and it cannot stop the Safe owner from removing the module.
- ERC-20 only. Native ETH spending is deliberately out of scope for v1.
- Not audited by a third party. The tests are the evidence, and the test file is meant to be read.

## Tests

| Test | Property |
|---|---|
| only the Safe can configure a mandate | config is Safe-gated |
| an agent spends inside the mandate | the Safe pays, the counter increments |
| enforces the per-transaction cap | single-tx bound |
| enforces the period cap across several spends | cumulative bound |
| rolls the window forward | allowance resets, unused allowance is not banked |
| stops at expiry | time bound, `remaining()` returns 0 |
| revocation takes effect immediately | kill switch |
| respects the recipient allowlist | unknown recipients rejected |
| a reentrant token cannot push past the cap | checks-effects-interactions holds under attack |
| rejects stranger, zero amount, bad recipient | input validation |
| rejects per-tx cap above the period cap | contradictory mandate refused |

## Roadmap

- Native ETH support through the same mandate struct.
- A per-recipient cap, for agents that pay many small invoices.
- A reference "agent spend" script that reads `remaining()` before it acts.

## License

MIT.
