// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {UnifiedExecutor} from "../src/UnifiedExecutor.sol";
import {AllowlistSeeder} from "./AllowlistSeeder.sol";

/// @notice Deploys UnifiedExecutor and seeds its allowlists from the generated registry JSON.
///
///   CHAIN=base OWNER_ADDRESS=0x... EXECUTION_WALLET=0x... \
///   forge script contracts/script/Deploy.s.sol --rpc-url base --broadcast --ledger
///
/// The broadcaster is the temporary owner while seeding. If OWNER_ADDRESS differs (cold wallet or
/// multisig), ownership is handed over with Ownable2Step: OWNER_ADDRESS must call acceptOwnership().
contract Deploy is Script, AllowlistSeeder {
    function run() external returns (UnifiedExecutor executor) {
        string memory chain = vm.envString("CHAIN");
        address owner = vm.envAddress("OWNER_ADDRESS");
        address operator = vm.envAddress("EXECUTION_WALLET");
        string memory json = _loadAllowlist(chain);
        require(vm.parseJsonUint(json, ".chainId") == block.chainid, "allowlist chainId mismatch");

        vm.startBroadcast();
        (, address broadcaster,) = vm.readCallers();
        executor = _deployAndSeed(json, broadcaster);
        executor.setOperator(operator, true);
        // Gas-wallet refill: below 0.002 ETH, top up to 0.004 ETH from WETH profit (override in wei).
        executor.setTopUp(uint128(vm.envOr("TOPUP_BELOW_WEI", uint256(0.002 ether))), uint128(vm.envOr("TOPUP_TO_WEI", uint256(0.004 ether))));
        if (owner != broadcaster) executor.transferOwnership(owner);
        vm.stopBroadcast();

        console2.log("UnifiedExecutor:", address(executor));
        console2.log("pending owner:  ", owner);
        console2.log("operator:       ", operator);
        console2.log("top-up below/to (wei):", executor.topUpBelow(), executor.topUpTo());
    }
}
