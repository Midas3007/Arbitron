# contracts/ — Phase 2

Foundry project (config in `/foundry.toml`, solc 0.8.28, `evm_version = cancun`).

- `src/UnifiedExecutor.sol`: single entry point `execute(strategyId, payload)`
  - `0` 2-way cross-DEX loop · `1` 3-asset/3-venue triangular · `2` Aave V3 `liquidationCall` + collateral dump · `3` ERC-4626 deposit/redeem + DEX leg
  - Flash-loan waterfall: Uniswap v4 `unlock/take/settle` → Balancer V2 → Balancer V3 → Aave V3 `flashLoanSimple`
  - EIP-1153 transient reentrancy lock + expected-callback-sender slot
  - Pool authentication by CREATE2 derivation (factory/deployer + init-code hash from `src/config/registry/venues.ts`)
  - SafeERC20 everywhere, `forceApprove` → 0 after use, on-chain token + venue allowlists, `minProfit` assertion, owner-only rescue
- `test/`: mainnet-fork tests (`BASE_FORK_RPC_URL`, `ARBITRUM_FORK_RPC_URL`)
- `script/`: deploy + allowlist seeding generated from the TS registry
