# venues/ — Phases 4–5

One adapter per `VenueKind` (uniswapV2/V3/V4, aerodromeV2, slipstream, pancakeV3, curve, balancerV2/V3, erc4626), each
exposing local exact-output math, state decoding from logs, and calldata encoding for the executor.
`intent/` holds the pluggable RFQ / Dutch-auction adapter interface (UniswapX, CoW, 1inch Fusion).
