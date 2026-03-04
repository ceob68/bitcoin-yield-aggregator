# YieldForge — First Bitcoin L1 Yield Aggregator

The first ERC-4626 style yield aggregator deployed natively on Bitcoin L1 via OP_NET.

## Contract
- **Network:** Bitcoin L1 (OP_NET)
- **Address:** `opt1sqr60xzphm8ckxe79xautg3l8wcdgrr9vty2dntgs`
- **Hex:** `0x442f1c35149a83744044bfb13fe085af36ce802dab696cd4f566b1e428c33b67`

## Features
- Multi-strategy vault: PerpForge LP + Yield Bonds + FlashLoan
- Auto-compound yield harvesting
- ERC-4626 share-based accounting
- Dynamic rebalancing across strategies
- 6.12% blended APY (8.2% / 5.4% / 3.8%)
- 10% performance fee on yield

## Strategies
| Strategy | APY | Allocation |
|---|---|---|
| PerpForge LP | 8.20% | 40% |
| Yield Bonds | 5.40% | 35% |
| FlashLoan Pool | 3.80% | 25% |
| **Blended Net** | **6.12%** | 100% |

## Stack
- Smart Contract: AssemblyScript compiled to WASM (OP_NET)
- Runtime: @btc-vision/btc-runtime
- Frontend: Vanilla HTML/CSS/JS

## Built for Vibecode Challenge Week 3 — OP_NET
