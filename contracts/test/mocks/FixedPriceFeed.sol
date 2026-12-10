// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

/// @notice TEST ONLY. A Chainlink-style feed with a settable price in slot 0. Fork tests put this
/// code at an Aave price source (anvil_setCode) to make a test borrower liquidatable.
contract FixedPriceFeed {
    int256 public price;

    function latestAnswer() external view returns (int256) {
        return price;
    }

    function decimals() external pure returns (uint8) {
        return 8;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, price, block.timestamp, block.timestamp, 1);
    }
}
