# sim/ — Phases 3–5

`Simulator` interface with three backends selected by `SIM_BACKEND`: `revm` (Rust sidecar over Unix socket), `eth_call`
(state-override pre-flight), `local` (pure TS math). The engine always falls back down this chain on error.
