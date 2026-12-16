// Deploys AgentGuard to Base Sepolia (or any EVM chain) and prints the address.
// Usage: RPC_URL=... PRIVATE_KEY=... SAFE_ADDRESS=... npm run deploy
const { ethers } = require("ethers");
const artifacts = require("../build/artifacts.json");

async function main() {
  const { RPC_URL, PRIVATE_KEY, SAFE_ADDRESS } = process.env;
  if (!RPC_URL || !PRIVATE_KEY || !SAFE_ADDRESS) {
    throw new Error("set RPC_URL, PRIVATE_KEY and SAFE_ADDRESS");
  }
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const wallet = new ethers.Wallet(PRIVATE_KEY, provider);
  const factory = new ethers.ContractFactory(artifacts.AgentGuard.abi, artifacts.AgentGuard.bytecode, wallet);
  const guard = await factory.deploy(SAFE_ADDRESS);
  await guard.waitForDeployment();
  const address = await guard.getAddress();
  console.log("AgentGuard deployed at", address);
  console.log("Safe must call enableModule(", address, ")");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
