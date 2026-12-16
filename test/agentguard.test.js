const { expect } = require("chai");
const ganache = require("ganache");
const { ethers } = require("ethers");

const artifacts = require("../build/artifacts.json");
const DAY = 24 * 60 * 60;

async function expectRevert(promiseOrFn, name, contract) {
  let err;
  try {
    let value = typeof promiseOrFn === "function" ? promiseOrFn() : promiseOrFn;
    value = await value;
    if (value && typeof value.wait === "function") await value.wait();
  } catch (e) {
    err = e;
  }
  if (!err) throw new Error(`expected revert ${name}, but the call succeeded`);

  const candidates = [
    err.data,
    err.info?.error?.data,
    err.info?.error?.data?.result,
    err.info?.error?.result,
    err.error?.data,
    err.error?.result,
    err.revert?.data,
  ].filter((d) => typeof d === "string" && d.startsWith("0x") && d.length >= 10);

  for (const data of candidates) {
    try {
      const parsed = contract.interface.parseError(data);
      if (parsed && parsed.name === name) return;
    } catch (_) {}
  }

  const text = `${err.shortMessage || ""} ${err.message || ""} ${JSON.stringify(err.info?.error || {})}`;
  if (text.includes(name)) return;
  throw new Error(`expected revert ${name}, got: ${text.slice(0, 400)}`);
}

describe("AgentGuard", function () {
  this.timeout(120000);

  let provider, deployer, agent, recipient, stranger;
  let safe, guard, token, chain;

  const deploy = async (name, signer, args = []) => {
    const a = artifacts[name];
    const factory = new ethers.ContractFactory(a.abi, a.bytecode, signer);
    const c = await factory.deploy(...args);
    await c.waitForDeployment();
    return c;
  };

  const asSafe = async (name, args) => {
    const data = guard.interface.encodeFunctionData(name, args);
    return safe.callModule(await guard.getAddress(), data);
  };

  const advance = async (seconds) => {
    await chain.request({ method: "evm_increaseTime", params: [seconds] });
    await chain.request({ method: "evm_mine", params: [] });
  };

  const now = async () => BigInt((await provider.getBlock("latest")).timestamp);

  const issue = async (overrides = {}) => {
    const t = await now();
    const cfg = {
      perTxCap: 100n,
      periodCap: 250n,
      periodLength: BigInt(DAY),
      expiry: t + BigInt(30 * DAY),
      ...overrides,
    };
    await asSafe("setMandate", [
      await agent.getAddress(),
      await token.getAddress(),
      cfg.perTxCap,
      cfg.periodCap,
      cfg.periodLength,
      cfg.expiry,
    ]);
    return cfg;
  };

  beforeEach(async function () {
    chain = ganache.provider({ logging: { quiet: true }, wallet: { totalAccounts: 6 } });
    provider = new ethers.BrowserProvider(chain);
    const signers = [];
    for (let i = 0; i < 4; i++) signers.push(await provider.getSigner(i));
    [deployer, agent, recipient, stranger] = signers;

    safe = await deploy("MockSafe", deployer);
    guard = await deploy("AgentGuard", deployer, [await safe.getAddress()]);
    await (await safe.enableModule(await guard.getAddress())).wait();

    token = await deploy("MockERC20", deployer);
    await (await token.mint(await safe.getAddress(), 1_000_000n)).wait();
  });

  it("only the Safe can configure a mandate", async () => {
    const t = await now();
    await expectRevert(
      guard.connect(stranger).setMandate(await agent.getAddress(), await token.getAddress(), 100, 100, DAY, t + 1000n),
      "NotSafe",
      guard
    );
  });

  it("an agent spends inside the mandate and the Safe pays", async () => {
    await issue();
    const safeAddr = await safe.getAddress();
    const rcpt = await recipient.getAddress();
    const tk = await token.getAddress();
    const before = await token.balanceOf(rcpt);

    const tx = await guard.connect(agent).spend(tk, rcpt, 60);
    const receipt = await tx.wait();
    const log = receipt.logs.map((l) => { try { return guard.interface.parseLog(l); } catch { return null; } }).find((l) => l && l.name === "Spent");
    expect(log.args.amount).to.equal(60n);
    expect(log.args.spentInPeriod).to.equal(60n);

    expect(await token.balanceOf(rcpt)).to.equal(before + 60n);
    expect(await token.balanceOf(safeAddr)).to.equal(1_000_000n - 60n);
    const m = await guard.mandates(await agent.getAddress(), tk);
    expect(m.spentInPeriod).to.equal(60n);
  });

  it("enforces the per-transaction cap", async () => {
    await issue();
    await expectRevert(
      guard.connect(agent).spend(await token.getAddress(), await recipient.getAddress(), 101),
      "PerTxCapExceeded",
      guard
    );
  });

  it("enforces the period cap across several spends", async () => {
    await issue();
    const r = await recipient.getAddress();
    const tk = await token.getAddress();
    await (await guard.connect(agent).spend(tk, r, 100)).wait();
    await (await guard.connect(agent).spend(tk, r, 100)).wait();
    await expectRevert(() => guard.connect(agent).spend.staticCall(tk, r, 100), "PeriodCapExceeded", guard);
    await expectRevert(() => guard.connect(agent).spend(tk, r, 100), "reverted", guard);
    expect(await guard.remaining(await agent.getAddress(), tk)).to.equal(50n);
  });

  it("rolls the window forward and does not bank unused allowance", async () => {
    await issue();
    const r = await recipient.getAddress();
    const tk = await token.getAddress();
    await (await guard.connect(agent).spend(tk, r, 100)).wait();
    await advance(DAY + 1);
    expect(await guard.remaining(await agent.getAddress(), tk)).to.equal(100n);
    await (await guard.connect(agent).spend(tk, r, 100)).wait();
    const m = await guard.mandates(await agent.getAddress(), tk);
    expect(m.spentInPeriod).to.equal(100n);
  });

  it("stops at expiry", async () => {
    const t = await now();
    await issue({ expiry: t + BigInt(60) });
    await advance(120);
    await expectRevert(
      guard.connect(agent).spend(await token.getAddress(), await recipient.getAddress(), 10),
      "MandateExpired",
      guard
    );
    expect(await guard.remaining(await agent.getAddress(), await token.getAddress())).to.equal(0n);
  });

  it("revocation takes effect immediately", async () => {
    await issue();
    await asSafe("revoke", [await agent.getAddress(), await token.getAddress()]);
    await expectRevert(
      guard.connect(agent).spend(await token.getAddress(), await recipient.getAddress(), 10),
      "NoMandate",
      guard
    );
  });

  it("respects the recipient allowlist when it is on", async () => {
    await issue();
    const tk = await token.getAddress();
    await asSafe("setRecipient", [await agent.getAddress(), tk, await recipient.getAddress(), true]);
    await asSafe("setAllowlistOnly", [await agent.getAddress(), tk, true]);

    await expectRevert(
      guard.connect(agent).spend(tk, await stranger.getAddress(), 10),
      "RecipientNotAllowed",
      guard
    );
    await (await guard.connect(agent).spend(tk, await recipient.getAddress(), 10)).wait();
  });

  it("a reentrant token cannot push the agent past its cap", async () => {
    const evil = await deploy("ReentrantToken", deployer);
    await (await evil.mint(await safe.getAddress(), 1_000n)).wait();
    const agentContract = await deploy("ReenteringAgent", deployer, [await guard.getAddress()]);
    await (await evil.setCallback(await agentContract.getAddress())).wait();

    const t = await now();
    await asSafe("setMandate", [
      await agentContract.getAddress(),
      await evil.getAddress(),
      100n,
      100n,
      BigInt(DAY),
      t + BigInt(DAY),
    ]);

    await (await agentContract.spend(await evil.getAddress(), await recipient.getAddress(), 100)).wait();

    expect(await evil.balanceOf(await safe.getAddress())).to.equal(900n);
    expect(await evil.balanceOf(await recipient.getAddress())).to.equal(100n);
    const m = await guard.mandates(await agentContract.getAddress(), await evil.getAddress());
    expect(m.spentInPeriod).to.equal(100n);
  });

  it("rejects a stranger, a zero amount and a bad recipient", async () => {
    await issue();
    const tk = await token.getAddress();
    await expectRevert(guard.connect(stranger).spend(tk, await recipient.getAddress(), 10), "NoMandate", guard);
    await expectRevert(guard.connect(agent).spend(tk, await recipient.getAddress(), 0), "ZeroAmount", guard);
    await expectRevert(guard.connect(agent).spend(tk, await safe.getAddress(), 10), "BadRecipient", guard);
  });

  it("rejects a mandate whose per-tx cap is above the period cap", async () => {
    const t = await now();
    await expectRevert(
      asSafe("setMandate", [await agent.getAddress(), await token.getAddress(), 500n, 100n, BigInt(DAY), t + 1000n]),
      "PerTxCapExceeded",
      guard
    );
  });
});
