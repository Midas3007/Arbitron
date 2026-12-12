// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {UnifiedExecutor} from "../src/UnifiedExecutor.sol";

/// @notice Deploys UnifiedExecutor and seeds every allowlist from contracts/script/allowlist/<chain>.json
///         (generated from the TypeScript registry by `npm run gen:allowlist`). Shared by Deploy.s.sol
///         and the fork tests so both exercise the exact production seeding path.
abstract contract AllowlistSeeder {
    Vm private constant _VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    /// Keys in alphabetical order (forge decodes JSON objects into structs alphabetically).
    struct VenueJson {
        uint256 feeBps;
        bytes32 initCodeHash;
        address key;
        uint256 kind;
    }

    function _loadAllowlist(string memory chain) internal view returns (string memory) {
        return _VM.readFile(string.concat(_VM.projectRoot(), "/contracts/script/allowlist/", chain, ".json"));
    }

    /// @dev The caller of this function becomes the executor's owner and sends the seeding calls.
    function _deployAndSeed(string memory json, address initialOwner) internal returns (UnifiedExecutor executor) {
        executor = new UnifiedExecutor(
            initialOwner,
            _VM.parseJsonAddress(json, ".wrappedNative"),
            _VM.parseJsonAddress(json, ".poolManager"),
            _VM.parseJsonAddress(json, ".balancerV2Vault"),
            _VM.parseJsonAddress(json, ".balancerV3Vault"),
            _VM.parseJsonAddress(json, ".aavePool"),
            _VM.parseJsonAddress(json, ".morpho")
        );
        executor.setTokens(_VM.parseJsonAddressArray(json, ".tokens"), true);
        executor.setDirectPools(_VM.parseJsonAddressArray(json, ".directPools"), true);
        address[] memory hooks = _VM.parseJsonAddressArray(json, ".v4Hooks");
        if (hooks.length > 0) executor.setV4Hooks(hooks, true);

        VenueJson[] memory venues = abi.decode(_VM.parseJson(json, ".venues"), (VenueJson[]));
        for (uint256 i; i < venues.length; ++i) {
            executor.setVenue(venues[i].key, uint8(venues[i].kind), uint16(venues[i].feeBps), venues[i].initCodeHash);
        }
    }
}
